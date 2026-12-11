import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Text,
  View,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ScrollView,
  Platform,
} from 'react-native';
import { firestoreFetch, FIRESTORE_BASE } from './firestore';
import Avatar from './Avatar';
import {
  BASE_CURRENCY as LEGACY_BASE, // expenses saved before the trip currency existed were in this
  CURRENCIES,
} from './expenseOptions';
import Popup from './Popup';
import { P, ui, screenContent } from './ui';
import { useTrip } from './trip';
import { store, useOnline, isOnlineNow, isNetworkError, getRate } from './offline';
import { isPersonal, buildStats, buildTransfers, myFlows, myPersonalExpenses } from './expenseStats';

const money = n => Number(n).toFixed(2);
const MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

const PENDING_KEY = 'pending-expenses'; // expenses saved on this phone, waiting to be sent
const PENDING_PREFIX = 'pending:';

// An id the app makes up itself, so a retry can never create the same expense twice
const newDocId = () => 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Turns a waiting expense into the format the database expects
const toFields = item => ({
  what: { stringValue: item.what },
  amount: { doubleValue: item.amount },
  currency: { stringValue: item.currency },
  rate: { doubleValue: item.rate },
  amountBase: { doubleValue: item.amountBase },
  baseCurrency: { stringValue: item.baseCurrency || LEGACY_BASE },
  payer: { stringValue: item.payer },
  split: { arrayValue: { values: item.split.map(name => ({ stringValue: name })) } },
  category: { stringValue: 'other' },
  // this expense's own rate for showing it in another currency (for example 1 NZD = 4.8 HKD).
  // altRate 0 = none typed, so the live rate is used.
  altCurrency: { stringValue: item.altRate > 0 ? item.altCurrency || '' : '' },
  altRate: { doubleValue: item.altRate > 0 ? item.altRate : 0 },
  addedByName: { stringValue: item.addedByName || '' },
  addedByCharacter: { stringValue: item.addedByCharacter || '' },
});

// A row of pill buttons; `selected(id)` says which are on
function Pills({ items, selected, onPress }) {
  return (
    <View style={ui.row}>
      {items.map(([id, label]) => (
        <TouchableOpacity
          key={id}
          onPress={() => onPress(id)}
          style={[ui.pill, ui.pillSmall, selected(id) && ui.pillActive]}
        >
          <Text style={[ui.pillText, ui.pillTextSmall]}>{label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

// Two views of the list: everyone's expenses, or just my own personal ones
const LIST_FILTERS = [
  ['all', 'Everyone'],
  ['personal', 'Personal'],
];

export default function ExpensesScreen({ authToken, profile, defaultCurrency }) {
  const scrollRef = useRef(null);
  const online = useOnline();
  const trip = useTrip();
  const base = trip.currency; // the trip's local currency; the settle-up is worked out in this

  // Start from what was saved last time, so the screen is not empty when offline
  const [members, setMembers] = useState(() => store.get('cache-members', []));
  const [expenses, setExpenses] = useState(() => store.get('cache-expenses', []));
  const [pending, setPending] = useState(() => store.get(PENDING_KEY, []));
  const pendingRef = useRef(pending);

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editOrig, setEditOrig] = useState(null); // { currency, rate } of the expense being edited

  const [what, setWhat] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState(base);
  const [rate, setRate] = useState('1');
  const [rateNote, setRateNote] = useState('');
  const [payer, setPayer] = useState('');
  const [split, setSplit] = useState([]);
  const [personal, setPersonal] = useState(false); // only the payer shares it
  const [altRateInput, setAltRateInput] = useState(''); // this expense's own rate, optional

  const [displayCurrency, setDisplayCurrency] = useState(defaultCurrency || base);
  const [displayRate, setDisplayRate] = useState(1); // the live rate
  const [displayNote, setDisplayNote] = useState('');

  // filter for the list of expenses
  const [listFilter, setListFilter] = useState('all'); // all | personal (my own personal expenses)
  const [spendOpen, setSpendOpen] = useState(false); // is the My spending card expanded?

  // The default currency is only for showing totals. It is added to the buttons if it is not
  // already in the list, so it can be picked for "Show amounts in" and for expenses.
  const currencyList = [...new Set([base, ...CURRENCIES, ...(defaultCurrency ? [defaultCurrency] : [])])];

  // If the default currency arrives or changes after this screen opens, totals follow it
  useEffect(() => {
    setDisplayCurrency(defaultCurrency || base);
  }, [defaultCurrency, base]);

  // Keeps the waiting list in memory, on screen and on the phone
  const updatePending = fn => {
    const next = fn(pendingRef.current);
    pendingRef.current = next;
    store.set(PENDING_KEY, next);
    setPending(next);
  };

  const loadAll = useCallback(async () => {
    try {
      const membersResponse = await firestoreFetch(
        `${FIRESTORE_BASE}/profiles?pageSize=300`,
        authToken
      );
      const membersData = await membersResponse.json();

      const nextMembers = (membersData.documents || [])
        .map(doc => ({
          id: doc.name,
          name: doc.fields?.name?.stringValue || '',
          character: doc.fields?.character?.stringValue || 'fox',
        }))
        .filter(member => member.name);
      setMembers(nextMembers);
      store.set('cache-members', nextMembers);

      const expensesResponse = await firestoreFetch(
        `${FIRESTORE_BASE}/expenses?pageSize=300`,
        authToken
      );
      const expensesData = await expensesResponse.json();

      const nextExpenses = (expensesData.documents || []).map(doc => {
        const f = doc.fields || {};
        const amount = Number(f.amount?.doubleValue ?? f.amount?.integerValue ?? 0);
        const rate = Number(f.rate?.doubleValue ?? f.rate?.integerValue ?? 1);
        const amountBase =
          f.amountBase?.doubleValue !== undefined || f.amountBase?.integerValue !== undefined
            ? Number(f.amountBase.doubleValue ?? f.amountBase.integerValue)
            : amount * rate;

        return {
          id: doc.name,
          what: f.what?.stringValue || '',
          amount,
          currency: f.currency?.stringValue || LEGACY_BASE,
          rate,
          amountBase,
          baseCurrency: f.baseCurrency?.stringValue || LEGACY_BASE,
          category: f.category?.stringValue || 'other',
          payer: f.payer?.stringValue || '',
          split: (f.split?.arrayValue?.values || []).map(v => v.stringValue),
          altCurrency: f.altCurrency?.stringValue || '',
          altRate: Number(f.altRate?.doubleValue ?? f.altRate?.integerValue ?? 0),
          addedByName: f.addedByName?.stringValue || '',
          addedByCharacter: f.addedByCharacter?.stringValue || '',
        };
      });
      setExpenses(nextExpenses);
      store.set('cache-expenses', nextExpenses);
    } catch (error) {
      if (!isNetworkError(error)) console.error('Error loading expenses:', error);
    }
  }, [authToken]);

  // Sends the expenses saved on this phone, one by one. Whatever fails stays in the list
  // and is tried again later.
  const flushing = useRef(false);
  const flush = useCallback(async () => {
    if (flushing.current || !authToken || !isOnlineNow()) return;
    flushing.current = true;
    let sent = 0;

    try {
      for (const item of [...pendingRef.current]) {
        try {
          await firestoreFetch(
            `${FIRESTORE_BASE}/expenses?documentId=${item.docId}`,
            authToken,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields: toFields(item) }),
            }
          );
        } catch (error) {
          // 409 = this one was already saved (the reply got lost), so it counts as sent
          if (!String(error.message).includes('(409)')) throw error;
        }
        updatePending(list => list.filter(p => p.docId !== item.docId));
        sent += 1;
      }
    } catch (error) {
      if (!isNetworkError(error)) console.error('Error syncing expenses:', error);
    } finally {
      flushing.current = false;
    }

    if (sent) loadAll();
  }, [authToken, loadAll]);

  // On open, every 5 seconds, and straight away when the signal comes back
  useEffect(() => {
    if (!authToken) return undefined;
    const run = async () => {
      await flush();
      await loadAll();
    };
    run();
    const timer = setInterval(run, 5000);
    return () => clearInterval(timer);
  }, [authToken, flush, loadAll, online]);

  // Remember today's exchange rates so they can still be used offline
  useEffect(() => {
    if (online) getRate(base, 'USD');
  }, [online, base]);

  // Rate for the form: live rate, or the saved rate when editing with the same currency
  useEffect(() => {
    if (!showForm) return undefined;

    if (currency === base) {
      setRate('1');
      setRateNote('');
      return undefined;
    }

    if (editOrig && currency === editOrig.currency) {
      setRate(String(editOrig.rate));
      setRateNote('Saved rate for this expense. Edit it if needed.');
      return undefined;
    }

    let active = true;
    setRateNote('Fetching rate...');

    getRate(currency, base).then(({ rate: r, cached }) => {
      if (!active) return;
      if (r) {
        setRate(String(Number(r.toPrecision(5))));
        setRateNote(
          cached
            ? 'Offline: using the last saved rate. Edit it if your bank or card rate differs.'
            : 'Live rate. Edit it if your bank or card rate differs.'
        );
      } else {
        setRate('');
        setRateNote('Could not get the rate. Please type it in.');
      }
    });

    return () => {
      active = false;
    };
  }, [currency, showForm, editOrig, base]);

  // The LIVE rate for showing the totals in another currency
  useEffect(() => {
    if (displayCurrency === base) {
      setDisplayRate(1);
      setDisplayNote('');
      return undefined;
    }

    let active = true;
    setDisplayRate(null);
    setDisplayNote('Fetching rate...');

    getRate(base, displayCurrency).then(({ rate: r, cached }) => {
      if (!active) return;
      if (r) {
        setDisplayRate(r);
        setDisplayNote(
          `1 ${base} = ${Number(r.toPrecision(5))} ${displayCurrency} (${
            cached ? 'last saved rate' : 'live rate'
          })`
        );
      } else {
        setDisplayNote('Could not get the rate, showing ' + base + '.');
      }
    });

    return () => {
      active = false;
    };
  }, [displayCurrency, base]);

  // Expenses on screen = saved ones + the ones still waiting to be sent
  const savedIds = new Set(expenses.map(e => e.id.split('/').pop()));
  const waiting = pending
    .filter(p => !savedIds.has(p.docId))
    .map(p => ({
      id: PENDING_PREFIX + p.docId,
      pending: true,
      what: p.what,
      amount: p.amount,
      currency: p.currency,
      rate: p.rate,
      amountBase: p.amountBase,
      baseCurrency: p.baseCurrency || base,
      category: 'other',
      payer: p.payer,
      split: p.split,
      altCurrency: p.altCurrency || '',
      altRate: p.altRate || 0,
      addedByName: p.addedByName,
      addedByCharacter: p.addedByCharacter,
    }))
    .reverse();
  const rawExpenses = [...waiting, ...expenses];

  // If the trip currency was changed after some expenses were saved, those expenses are
  // converted into the current trip currency (live rate, or the last saved one when offline)
  const [oldBaseRates, setOldBaseRates] = useState({});
  const otherBases = [...new Set(rawExpenses.map(e => e.baseCurrency).filter(c => c && c !== base))];
  const otherKey = otherBases.join(',');
  useEffect(() => {
    let active = true;
    otherBases.forEach(code => {
      getRate(code, base).then(({ rate: r }) => {
        if (active && r) {
          setOldBaseRates(prev => (prev[`${code}>${base}`] === r ? prev : { ...prev, [`${code}>${base}`]: r }));
        }
      });
    });
    return () => {
      active = false;
    };
  }, [otherKey, base]);

  const allExpenses = rawExpenses.map(e => {
    if (e.baseCurrency === base) return e;
    if (e.currency === base) return { ...e, amountBase: e.amount, baseCurrency: base, converted: true };
    const r = oldBaseRates[`${e.baseCurrency}>${base}`];
    return { ...e, amountBase: r ? e.amountBase * r : e.amountBase, baseCurrency: base, converted: true };
  });

  const scrollTop = () => {
    if (scrollRef.current) scrollRef.current.scrollTo({ y: 0, animated: true });
  };

  const openForm = () => {
    setEditingId(null);
    setEditOrig(null);
    setWhat('');
    setAmount('');
    setCurrency(base); // new expenses start in the local (trip) currency
    setRate('1');
    setRateNote('');
    setPayer(profile.name);
    setSplit([]); // nobody ticked: choose who shares it (or tap 👥 Everyone)
    setPersonal(false);
    setAltRateInput('');
    setShowForm(true);
    scrollTop();
  };

  const startEdit = expense => {
    setEditingId(expense.id);
    // a saved rate is only reusable if it was against the current trip currency
    setEditOrig(expense.converted ? null : { currency: expense.currency, rate: expense.rate });
    setWhat(expense.what);
    setAmount(String(expense.amount));
    setCurrency(expense.currency);
    setRate(String(expense.rate));
    setRateNote('');
    setPayer(expense.payer);
    setSplit(expense.split);
    setPersonal(isPersonal(expense));
    // show the saved own rate when it is for the currency being viewed
    setAltRateInput(
      expense.altRate > 0 && expense.altCurrency === displayCurrency ? String(expense.altRate) : ''
    );
    setShowForm(true);
    scrollTop();
  };

  const closeForm = () => {
    setShowForm(false);
    setEditingId(null);
    setEditOrig(null);
  };

  const toggleSplit = name => {
    setSplit(previous =>
      previous.includes(name)
        ? previous.filter(person => person !== name)
        : [...previous, name]
    );
  };

  // Who shares this expense: just the payer when it is personal, otherwise the ticked people
  const effectiveSplit = personal && payer ? [payer] : split;

  const numericAmount = Number(amount.replace(',', '.'));
  const numericRate = Number(rate.replace(',', '.'));
  const previewBase =
    Number.isFinite(numericAmount) && Number.isFinite(numericRate)
      ? numericAmount * numericRate
      : 0;

  // The currency this expense could also be shown in with its own rate: the one chosen in
  // "Show amounts in". No box when that is the trip currency or the same as the expense's currency.
  const altTarget = displayCurrency !== base && displayCurrency !== currency ? displayCurrency : '';
  const altNumber = Number(String(altRateInput).replace(',', '.'));
  const altValid = Number.isFinite(altNumber) && altNumber > 0;
  const altPreview = altTarget && altValid ? numericAmount * numericRate * altNumber : 0;

  const needsSignal = () =>
    alert(
      "You're offline. New expenses are saved on this phone and sent later, but changing or deleting an expense that is already saved needs a connection."
    );

  const saveExpense = async () => {
    if (altTarget && String(altRateInput).trim() !== '' && !altValid) {
      alert(`The ${base} → ${altTarget} rate should be a number such as 4.8, or leave it empty to use the live rate.`);
      return;
    }
    if (
      !what.trim() ||
      !Number.isFinite(numericAmount) ||
      numericAmount <= 0 ||
      !Number.isFinite(numericRate) ||
      numericRate <= 0 ||
      !payer ||
      effectiveSplit.length === 0
    ) {
      alert(
        'Enter a description, a valid amount and exchange rate, select who paid, and select who shares it.'
      );
      return;
    }

    const values = {
      what: what.trim(),
      amount: numericAmount,
      currency,
      rate: numericRate,
      amountBase: numericAmount * numericRate,
      baseCurrency: base,
      payer,
      split: effectiveSplit,
      // empty box = no own rate (the live rate is used when viewing in that currency)
      altCurrency: altTarget && altValid ? altTarget : '',
      altRate: altTarget && altValid ? altNumber : 0,
    };

    // Editing one that is still waiting on this phone: just update it there
    if (editingId && editingId.startsWith(PENDING_PREFIX)) {
      const docId = editingId.slice(PENDING_PREFIX.length);
      updatePending(list => list.map(p => (p.docId === docId ? { ...p, ...values } : p)));
      closeForm();
      flush();
      return;
    }

    // Editing one that is already saved: needs a connection
    if (editingId) {
      const fields = {
        what: { stringValue: values.what },
        amount: { doubleValue: values.amount },
        currency: { stringValue: values.currency },
        rate: { doubleValue: values.rate },
        amountBase: { doubleValue: values.amountBase },
        baseCurrency: { stringValue: base },
        payer: { stringValue: values.payer },
        split: { arrayValue: { values: values.split.map(name => ({ stringValue: name })) } },
        altCurrency: { stringValue: values.altCurrency },
        altRate: { doubleValue: values.altRate },
      };

      try {
        // Editing: only change these fields, keep "Added by" as it was
        const mask = Object.keys(fields)
          .map(key => `updateMask.fieldPaths=${key}`)
          .join('&');

        await firestoreFetch(
          `https://firestore.googleapis.com/v1/${editingId}?${mask}`,
          authToken,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields }),
          }
        );
        closeForm();
        await loadAll();
      } catch (error) {
        if (isNetworkError(error) || !isOnlineNow()) {
          needsSignal();
        } else {
          console.error('Error saving expense:', error);
          alert('Could not save expense.');
        }
      }
      return;
    }

    // New expense: saved on this phone first, then sent. Works with no signal.
    updatePending(list => [
      ...list,
      {
        docId: newDocId(),
        ...values,
        addedByName: profile.name,
        addedByCharacter: profile.character,
      },
    ]);
    closeForm();
    flush();
  };

  const deleteExpense = async id => {
    // Still waiting on this phone: just remove it
    if (id.startsWith(PENDING_PREFIX)) {
      const docId = id.slice(PENDING_PREFIX.length);
      updatePending(list => list.filter(p => p.docId !== docId));
      if (id === editingId) closeForm();
      return;
    }

    try {
      await firestoreFetch(
        `https://firestore.googleapis.com/v1/${id}`,
        authToken,
        { method: 'DELETE' }
      );
      if (id === editingId) closeForm();
      await loadAll();
    } catch (error) {
      if (isNetworkError(error) || !isOnlineNow()) {
        needsSignal();
      } else {
        console.error('Error deleting expense:', error);
        alert('Could not delete expense.');
      }
    }
  };

  // ---- showing the amounts in another currency (for example HKD) ----
  // Each expense is shown like this:
  //   paid in HKD                      -> exactly the HKD amount you typed (never converted)
  //   has its OWN rate for HKD         -> trip-currency amount x that rate   (typed when you added it)
  //   anything else                    -> trip-currency amount x the live rate
  // So every item can have its own bank rate, and nothing is shared between items.
  const viewing = displayCurrency !== base;
  const factor = displayRate || 1; // the live rate
  const ownRate = e => (viewing && e.altRate > 0 && e.altCurrency === displayCurrency ? e.altRate : 0);
  const canView = viewing && (!!displayRate || allExpenses.every(e => e.currency === displayCurrency || ownRate(e) > 0));
  const shownCurrency = canView ? displayCurrency : base;
  const shownAmount = e =>
    shownCurrency === base
      ? e.amountBase
      : e.currency === shownCurrency
      ? e.amount
      : e.amountBase * (ownRate(e) || factor);
  const exactCount = shownCurrency === base ? 0 : allExpenses.filter(e => e.currency === shownCurrency).length;
  const ownCount = shownCurrency === base ? 0 : allExpenses.filter(e => e.currency !== shownCurrency && ownRate(e) > 0).length;

  // The same expenses with their amounts already in the viewing currency. All the totals, shares,
  // balances and settle-up below are worked out from this list, so they add up in that currency.
  const calc = allExpenses.map(e => ({ ...e, amountBase: shownAmount(e) }));

  const show = n => money(n);
  const cur = n => `${shownCurrency} ${money(n)}`;

  // the small line next to "Show amounts in" is the live rate (used for items without their own)
  const rateLine = displayNote;

  // ---- the sums (see expenseStats.js) ----
  const stats = buildStats(calc, members.map(m => m.name));
  const transfers = buildTransfers(stats);
  const totalSpent = calc.reduce((sum, e) => sum + e.amountBase, 0);
  const characterOf = name => members.find(m => m.name === name)?.character;
  // the person who is furthest behind on paying their share
  const behind = stats.reduce((low, r) => (!low || r.balance < low.balance ? r : low), null);
  const nextPayer = allExpenses.length && behind && behind.balance < -0.005 ? behind : null;

  // my own numbers
  const mine = stats.find(r => r.name === profile.name) || {
    paid: 0,
    personal: 0,
    shared: 0,
    share: 0,
    balance: 0,
  };
  // my paid-for-others / paid-by-others breakdown (only used by the My spending card)
  const flows = myFlows(calc, profile.name);
  const flowLines = obj =>
    Object.entries(obj)
      .sort((a, b) => b[1] - a[1])
      .map(([name, amt]) => `${name} ${cur(amt)}`)
      .join(' · ');
  const personalTotal = calc.filter(isPersonal).reduce((s, e) => s + e.amountBase, 0);
  const sharedTotal = totalSpent - personalTotal;

  // the list (the cards use the original expenses; the total uses the viewing currency)
  const list =
    listFilter === 'personal' ? myPersonalExpenses(allExpenses, profile.name) : allExpenses;
  const listTotal = list.reduce((s, e) => s + shownAmount(e), 0);

  const memberItems = members.map(m => [m.name, m.name]);

  return (
    <View style={ui.screen}>
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={screenContent}
        keyboardShouldPersistTaps="handled"
      >
        {/* Header: thin. The people and the Add button share one row */}
        <View style={[ui.card, { paddingVertical: 8 }]}>
          <View style={{ paddingRight: 44 }}>
            <Text style={ui.kicker}>SPLIT THE LITTLE THINGS</Text>
            <Text style={ui.h2}>Expenses</Text>
          </View>

          {!online || pending.length > 0 ? (
            <View style={[ui.notice, { marginTop: 6 }]}>
              <Text style={ui.noticeText}>
                {!online
                  ? "📴 You're offline. New expenses are saved on this phone and sent when you're back online."
                  : '🔄 Sending your saved expenses...'}
                {pending.length > 0
                  ? `\n⏳ ${pending.length} expense${pending.length === 1 ? '' : 's'} waiting to sync.`
                  : ''}
              </Text>
            </View>
          ) : null}

          <View style={[ui.row, { marginTop: 6 }]}>
            {members.map(member => (
              <View key={member.id} style={styles.person}>
                <Avatar characterId={member.character} size={18} />
                <Text style={styles.personText}>{member.name}</Text>
              </View>
            ))}
            {!showForm && (
              <TouchableOpacity
                style={[ui.pill, ui.pillPrimary, { marginBottom: 4 }]}
                onPress={openForm}
              >
                <Text style={ui.pillText}>+ Add expense</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        {/* Currency for all the numbers on this page: label and rate on one line, then the
            currencies, then (for a currency other than the trip's) the rate you want to use */}
        <View style={[ui.card, { paddingVertical: 6 }]}>
          <View style={styles.curHead}>
            <Text style={styles.curLabel}>Show amounts in</Text>
            {rateLine ? (
              <Text style={styles.curNote} numberOfLines={1}>
                {rateLine}
              </Text>
            ) : null}
          </View>
          <View style={styles.curRow}>
            {currencyList.map((code, i) => (
              <TouchableOpacity
                key={code}
                style={[
                  styles.curPill,
                  displayCurrency === code && styles.curPillOn,
                  i === currencyList.length - 1 && { marginRight: 0 },
                ]}
                onPress={() => setDisplayCurrency(code)}
              >
                <Text style={styles.curPillText} numberOfLines={1}>
                  {code}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {viewing ? (
            <Text style={styles.rateHint}>
              Items with their own {base} → {displayCurrency} rate use it. The others use the live
              rate. Add the rate when you add or edit an item.
            </Text>
          ) : null}
        </View>

        {/* My spending: just me. Tap the header to show or hide the details */}
        <View style={ui.card}>
          <TouchableOpacity activeOpacity={0.7} onPress={() => setSpendOpen(o => !o)}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <View style={{ flex: 1 }}>
                <Text style={ui.kicker}>JUST YOU</Text>
                <Text style={ui.h3}>My spending, {profile.name}</Text>
              </View>
              <Text style={[ui.sub, { marginTop: 0, fontSize: 16 }]}>{spendOpen ? '▴' : '▾'}</Text>
            </View>
          </TouchableOpacity>

          {allExpenses.length === 0 ? (
            <View style={ui.notice}>
              <Text style={ui.noticeText}>Add an expense to see what you have spent.</Text>
            </View>
          ) : (
            <View>
              {/* Three boxes. Each label is one line, with a small description under the amount */}
              <View style={styles.miniWrap}>
                <View style={styles.mini}>
                  <Text style={styles.miniLabel} numberOfLines={1}>TOTAL</Text>
                  <Text style={styles.miniValue} numberOfLines={1}>{show(mine.share)}</Text>
                  <Text style={styles.miniSub} numberOfLines={1}>my spending</Text>
                </View>
                <View style={styles.mini}>
                  <Text style={styles.miniLabel} numberOfLines={1}>PERSONAL</Text>
                  <Text style={styles.miniValue} numberOfLines={1}>{show(mine.personal)}</Text>
                  <Text style={styles.miniSub} numberOfLines={1}>only me</Text>
                </View>
                <View style={styles.mini}>
                  <Text style={styles.miniLabel} numberOfLines={1}>👥 SHARED</Text>
                  <Text style={styles.miniValue} numberOfLines={1}>{show(mine.shared)}</Text>
                  <Text style={styles.miniSub} numberOfLines={1}>my part</Text>
                </View>
              </View>
              <Text style={ui.hint}>
                Amounts in {shownCurrency}. Total = personal + my part of shared.
                {spendOpen ? '' : ' Tap the arrow for details.'}
              </Text>

              {spendOpen ? (
                <View>
                  {/* How what I paid and what was spent on me fit together */}
                  <View style={ui.panel}>
                    <Text style={ui.strong}>What I paid</Text>
                    <View style={styles.calcRow}>
                      <Text style={styles.calcLabel}>I paid</Text>
                      <Text style={styles.calcValue}>{cur(flows.paid)}</Text>
                    </View>
                    <View style={styles.calcRow}>
                      <Text style={styles.calcLabel}>− paid for others (they repay me)</Text>
                      <Text style={styles.calcValue}>−{cur(flows.forOthers)}</Text>
                    </View>
                    <View style={[styles.calcRow, styles.calcTotal]}>
                      <Text style={[styles.calcLabel, { fontWeight: '800' }]}>= paid for myself</Text>
                      <Text style={[styles.calcValue, { fontWeight: '800' }]}>{cur(flows.ownPaid)}</Text>
                    </View>
                    <View style={styles.calcRow}>
                      <Text style={styles.calcLabel}>+ paid by others for me (I repay them)</Text>
                      <Text style={styles.calcValue}>+{cur(flows.byOthers)}</Text>
                    </View>
                    <View style={[styles.calcRow, styles.calcTotal]}>
                      <Text style={[styles.calcLabel, { fontWeight: '800' }]}>= total spending</Text>
                      <Text style={[styles.calcValue, { fontWeight: '800' }]}>{cur(flows.share)}</Text>
                    </View>

                    {Object.keys(flows.toMe).length > 0 ? (
                      <Text style={[ui.sub, { fontSize: 12, marginTop: 8 }]}>
                        I paid for: {flowLines(flows.toMe)}
                      </Text>
                    ) : null}
                    {Object.keys(flows.fromOthers).length > 0 ? (
                      <Text style={[ui.sub, { fontSize: 12, marginTop: 2 }]}>
                        Paid for me by: {flowLines(flows.fromOthers)}
                      </Text>
                    ) : null}
                  </View>

                  <View style={ui.notice}>
                    <Text style={ui.noticeText}>
                      {Math.abs(mine.balance) < 0.005
                        ? "You're even with the group."
                        : mine.balance > 0
                        ? `Others owe you ${cur(mine.balance)} in total.`
                        : `You owe others ${cur(-mine.balance)} in total.`}
                    </Text>
                  </View>
                  <Text style={ui.hint}>
                    This card is only about you. It does not change the totals, the shared costs
                    or "Who owes who", which still add everyone together. The amounts per person
                    are before netting, so "Who owes who" can show smaller payments.
                  </Text>
                </View>
              ) : null}
            </View>
          )}
        </View>

        {/* Total spent + settle up */}
        <View style={ui.card}>
          <Text style={ui.h3}>Total spent (everyone)</Text>

          <View style={styles.metric}>
            <Text style={styles.metricText}>{cur(totalSpent)}</Text>
          </View>
          {allExpenses.length > 0 ? (
            <Text style={ui.hint}>
              👥 Shared {cur(sharedTotal)} · Personal {cur(personalTotal)}
            </Text>
          ) : null}
          {exactCount > 0 ? (
            <Text style={ui.hint}>
              {exactCount} expense{exactCount === 1 ? '' : 's'} paid in {shownCurrency} show
              {exactCount === 1 ? 's' : ''} the exact {shownCurrency} amount (not converted).
            </Text>
          ) : null}
          {ownCount > 0 ? (
            <Text style={ui.hint}>
              {ownCount} expense{ownCount === 1 ? ' uses' : 's use'} {ownCount === 1 ? 'its' : 'their'} own
              {' '}{base} → {shownCurrency} rate.
            </Text>
          ) : null}

          <View style={ui.panel}>
            <Text style={ui.h3}>Who owes who</Text>
            {transfers.length === 0 ? (
              <View style={ui.notice}>
                <Text style={ui.noticeText}>
                  {allExpenses.length === 0 ? 'No balances to settle yet.' : 'Everyone is settled up! 🎉'}
                </Text>
              </View>
            ) : (
              transfers.map((transfer, index) => (
                <Text key={index} style={[ui.sub, { color: P.ink, marginTop: 6 }]}>
                  {transfer.from} → {transfer.to}:{' '}
                  <Text style={{ fontWeight: '800' }}>{cur(transfer.amount)}</Text>
                </Text>
              ))
            )}
          </View>

          <View style={ui.panel}>
            <Text style={ui.h3}>Who paid and spent what</Text>
            {allExpenses.length === 0 ? (
              <View style={ui.notice}>
                <Text style={ui.noticeText}>Add an expense to see who has paid what.</Text>
              </View>
            ) : (
              <View>
                {stats.map(r => {
                  const even = Math.abs(r.balance) < 0.005;
                  return (
                    <View key={r.name} style={styles.paidRow}>
                      <Avatar characterId={characterOf(r.name) || 'fox'} size={24} />
                      <View style={{ flex: 1, marginLeft: 8 }}>
                        <Text style={ui.strong}>
                          {r.name}
                          {r.name === profile.name ? ' (You)' : ''}
                        </Text>
                        <Text style={[ui.sub, { fontSize: 12 }]}>
                          Paid {cur(r.paid)} · Spent {cur(r.share)}
                        </Text>
                        <Text style={[ui.sub, { fontSize: 12, marginTop: 0 }]}>
                          Personal {cur(r.personal)} · 👥 Shared {cur(r.shared)}
                        </Text>
                      </View>
                      <View
                        style={[
                          ui.tag,
                          { backgroundColor: even ? '#fff' : r.balance > 0 ? P.mint : P.warnBg },
                        ]}
                      >
                        <Text style={ui.tagText}>
                          {even
                            ? 'Even'
                            : r.balance > 0
                            ? `+${show(r.balance)}`
                            : `−${show(-r.balance)}`}
                        </Text>
                      </View>
                    </View>
                  );
                })}

                <View style={ui.notice}>
                  <Text style={ui.noticeText}>
                    {nextPayer
                      ? `💳 Next to pay: ${nextPayer.name} (has paid the least compared with what was spent on them)`
                      : 'Everyone is even right now.'}
                  </Text>
                </View>
              </View>
            )}
            <Text style={ui.hint}>
              "Spent" is what was spent on that person. The number on the right is what they paid
              minus what was spent on them. Plus means others owe them, minus means they owe others.
            </Text>
          </View>
        </View>

        {/* All expenses, with filter */}
        <View style={ui.card}>
          <Text style={ui.h3}>
            Expenses ({list.length}
            {list.length !== allExpenses.length ? ` of ${allExpenses.length}` : ''})
          </Text>

          <View style={{ marginTop: 6 }}>
            <Pills
              items={LIST_FILTERS}
              selected={id => listFilter === id}
              onPress={setListFilter}
            />
          </View>
          {listFilter === 'personal' ? (
            <Text style={ui.hint}>
              Only expenses you paid for yourself. They add up to the Personal amount in My
              spending.
            </Text>
          ) : null}

          {allExpenses.length > 0 ? (
            <View style={ui.notice}>
              <Text style={ui.noticeText}>
                {listFilter === 'personal' ? 'My personal expenses add up to ' : 'Total of all '}
                {cur(listTotal)}
              </Text>
            </View>
          ) : null}

          {list.length === 0 && (
            <View style={ui.notice}>
              <Text style={ui.noticeText}>
                {allExpenses.length === 0
                  ? 'No expenses yet. Add one above to start splitting costs.'
                  : 'You have no personal expenses yet. Add one with Myself under Split between.'}
              </Text>
            </View>
          )}

          {list.map(expense => {
            const personalOne = isPersonal(expense);
            return (
              <View key={expense.id} style={ui.listCard}>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                  <View style={[ui.tag, personalOne && { backgroundColor: P.warnBg }]}>
                    <Text style={ui.tagText}>{personalOne ? 'Personal' : '👥 Shared'}</Text>
                  </View>
                  {expense.pending ? (
                    <Text style={[ui.sub, { marginTop: 0, marginLeft: 8, fontWeight: '800' }]}>
                      ⏳ Waiting to sync
                    </Text>
                  ) : null}
                </View>

                <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 2 }}>
                  <Text style={[ui.strong, { flex: 1, marginRight: 8 }]}>{expense.what}</Text>
                  <Text style={[ui.strong, { fontFamily: MONO }]}>
                    {expense.currency} {money(expense.amount)}
                  </Text>
                </View>

                {expense.currency !== base ? (
                  <Text style={ui.sub}>
                    ≈ {base} {money(expense.amountBase)}
                    {expense.converted ? '' : ` (rate ${expense.rate})`}
                  </Text>
                ) : null}

                {/* in the viewing currency, when it is another one */}
                {viewing && canView && expense.currency !== displayCurrency ? (
                  <Text style={ui.sub}>
                    ≈ {displayCurrency} {money(shownAmount(expense))}
                    {ownRate(expense) > 0 ? ` (rate ${Number(ownRate(expense).toPrecision(5))})` : ' (live rate)'}
                  </Text>
                ) : null}

                <Text style={ui.sub}>
                  {personalOne
                    ? `Paid by ${expense.payer} · only ${expense.payer}`
                    : `Paid by ${expense.payer} · split ${expense.split.length} ways${
                        expense.split.length ? ` (${expense.split.join(', ')})` : ''
                      }`}
                </Text>

                {expense.addedByCharacter ? (
                  <View style={ui.byRow}>
                    <Avatar characterId={expense.addedByCharacter} size={16} />
                    <Text style={[ui.sub, { marginTop: 0, marginLeft: 6, fontSize: 11 }]}>
                      Added by {expense.addedByName}
                    </Text>
                  </View>
                ) : null}

                <View style={[ui.row, { marginTop: 6 }]}>
                  <TouchableOpacity
                    style={[ui.pill, ui.pillSmall]}
                    onPress={() => startEdit(expense)}
                  >
                    <Text style={[ui.pillText, ui.pillTextSmall]}>Edit</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[ui.pill, ui.pillSmall, ui.pillDanger]}
                    onPress={() => deleteExpense(expense.id)}
                  >
                    <Text style={[ui.pillText, ui.pillTextSmall, ui.pillDangerText]}>Delete</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}
        </View>
      </ScrollView>

      {/* Add / edit popup */}
      <Popup visible={showForm} onClose={closeForm}>
        <View>
              <Text style={ui.kicker}>EXPENSE</Text>
              <Text style={ui.h2}>{editingId ? 'Edit expense' : 'Add expense'}</Text>

              <Text style={ui.label}>Description</Text>
              <TextInput
                style={ui.field}
                placeholder="What was it for? (e.g. Petrol)"
                placeholderTextColor="#8a9ca6"
                value={what}
                onChangeText={setWhat}
              />

              <Text style={ui.label}>Amount</Text>
              <TextInput
                style={ui.field}
                placeholder="0.00"
                placeholderTextColor="#8a9ca6"
                value={amount}
                onChangeText={setAmount}
                keyboardType="decimal-pad"
              />

              <Text style={ui.label}>Currency</Text>
              <Pills
                items={currencyList.map(code => [code, code])}
                selected={id => currency === id}
                onPress={setCurrency}
              />

              {currency !== base && (
                <View>
                  <View style={[ui.row, { marginTop: 4 }]}>
                    <Text style={[ui.sub, { marginTop: 0, marginRight: 8 }]}>1 {currency} =</Text>
                    <TextInput
                      style={[ui.field, { width: 110 }]}
                      value={rate}
                      onChangeText={setRate}
                      keyboardType="decimal-pad"
                      placeholder="rate"
                      placeholderTextColor="#8a9ca6"
                    />
                    <Text style={[ui.sub, { marginTop: 0, marginLeft: 8 }]}>{base}</Text>
                  </View>
                  {rateNote ? <Text style={ui.hint}>{rateNote}</Text> : null}
                  {previewBase > 0 ? (
                    <Text style={[ui.hint, { color: P.ink, fontWeight: '800' }]}>
                      ≈ {base} {money(previewBase)}
                    </Text>
                  ) : null}
                </View>
              )}

              {altTarget ? (
                <View>
                  <Text style={ui.label}>Rate to {altTarget} (optional)</Text>
                  <View style={[ui.row, { marginTop: 0 }]}>
                    <Text style={[ui.sub, { marginTop: 0, marginRight: 8 }]}>1 {base} =</Text>
                    <TextInput
                      style={[ui.field, { width: 110 }]}
                      value={altRateInput}
                      onChangeText={setAltRateInput}
                      keyboardType="decimal-pad"
                      placeholder={displayRate ? `live ${Number(displayRate.toPrecision(4))}` : 'live'}
                      placeholderTextColor="#8a9ca6"
                    />
                    <Text style={[ui.sub, { marginTop: 0, marginLeft: 8 }]}>{altTarget}</Text>
                  </View>
                  <Text style={ui.hint}>
                    Type your bank rate for this item. Leave it empty to use the live rate.
                  </Text>
                  {altPreview > 0 ? (
                    <Text style={[ui.hint, { color: P.ink, fontWeight: '800' }]}>
                      ≈ {altTarget} {money(altPreview)}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              <Text style={ui.label}>Paid by</Text>
              <Pills
                items={memberItems}
                selected={id => payer === id}
                onPress={setPayer}
              />

              <Text style={ui.label}>Split between</Text>
              <View style={ui.row}>
                <TouchableOpacity
                  style={[ui.pill, ui.pillSmall, personal && ui.pillActive]}
                  onPress={() => setPersonal(p => !p)}
                >
                  <Text style={[ui.pillText, ui.pillTextSmall]}>
                    {personal ? '✓ ' : ''}{!payer || payer === profile.name ? 'Myself' : `Just ${payer}`}
                  </Text>
                </TouchableOpacity>
                {!personal ? (
                  <TouchableOpacity
                    style={[ui.pill, ui.pillSmall]}
                    onPress={() => setSplit(members.map(m => m.name))}
                  >
                    <Text style={[ui.pillText, ui.pillTextSmall]}>👥 Everyone</Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              {personal ? (
                <Text style={ui.hint}>
                  Only {payer || 'the payer'} shares this, so it counts as their own spending and
                  won't change who owes who.
                </Text>
              ) : (
                <View style={[ui.row, { marginTop: 4 }]}>
                  {members.map(member => {
                    const on = split.includes(member.name);
                    return (
                      <TouchableOpacity
                        key={member.id}
                        onPress={() => toggleSplit(member.name)}
                        style={[ui.pill, ui.pillSmall, on && ui.pillActive]}
                      >
                        <Text style={[ui.pillText, ui.pillTextSmall]}>
                          {on ? '✓ ' : ''}{member.name}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}

              <View style={[ui.row, { marginTop: 12 }]}>
                <TouchableOpacity style={[ui.pill, ui.pillPrimary]} onPress={saveExpense}>
                  <Text style={ui.pillText}>{editingId ? 'Save changes' : 'Save expense'}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={ui.pill} onPress={closeForm}>
                  <Text style={ui.pillText}>Cancel</Text>
                </TouchableOpacity>
              </View>
        </View>
      </Popup>
    </View>
  );
}

const styles = StyleSheet.create({
  // the member chips in the header
  person: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#9dbcae',
    borderRadius: 999,
    paddingVertical: 2,
    paddingHorizontal: 7,
    marginRight: 4,
    marginBottom: 4,
  },
  personText: { color: P.ink, fontWeight: '800', fontSize: 11, marginLeft: 5 },

  // "Show amounts in" card: label + rate on one line, then one row of currencies
  curHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 },
  curLabel: { color: P.ink, fontSize: 11.5, fontWeight: '800' },
  curNote: { color: P.kicker, fontSize: 10.5, flexShrink: 1, marginLeft: 8, textAlign: 'right' },
  curRow: { flexDirection: 'row', flexWrap: 'nowrap' },
  curPill: {
    flex: 1,
    backgroundColor: '#fff',
    borderWidth: 2,
    borderColor: P.ink,
    borderRadius: 999,
    paddingVertical: 1.5,
    marginRight: 3,
    alignItems: 'center',
  },
  curPillOn: { backgroundColor: P.gold },
  curPillText: { color: P.ink, fontWeight: '800', fontSize: 11 },

  // a small note under the currency buttons
  rateHint: { color: P.kicker, fontSize: 10.5, marginTop: 4 },

  metric: {
    backgroundColor: P.panel,
    borderWidth: 2,
    borderColor: P.ink,
    borderRadius: 14,
    padding: 8,
    marginTop: 6,
  },
  metricText: { color: P.ink, fontSize: 24, fontWeight: '800', fontFamily: MONO },

  // "My spending" boxes, three in a row
  miniWrap: { flexDirection: 'row', justifyContent: 'space-between' },
  mini: {
    width: '32%',
    backgroundColor: P.panel,
    borderWidth: 2,
    borderColor: P.ink,
    borderRadius: 12,
    paddingVertical: 6,
    paddingHorizontal: 8,
    marginTop: 6,
  },
  miniLabel: { color: P.muted, fontSize: 10, fontWeight: '800', letterSpacing: 0.4 },
  miniValue: { color: P.ink, fontSize: 14, fontWeight: '800', fontFamily: MONO, marginTop: 1 },
  miniSub: { color: P.muted, fontSize: 10, marginTop: 0 },

  // the little sums in My spending
  calcRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 },
  calcLabel: { color: P.ink, fontSize: 13, flex: 1, marginRight: 8 },
  calcValue: { color: P.ink, fontSize: 13, fontFamily: MONO },
  calcTotal: { borderTopWidth: 1, borderTopColor: P.fieldBorder, marginTop: 2, paddingTop: 5 },

  paidRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: P.fieldBorder,
  },
});