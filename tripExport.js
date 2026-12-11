import { Platform } from 'react-native';
import { firestoreFetch, FIRESTORE_BASE } from './firestore';
import { getRate } from './offline';
import { getCategory } from './categories';
import { BASE_CURRENCY as LEGACY_BASE } from './expenseOptions';
import { isPersonal, buildStats, buildTransfers } from './expenseStats';
import { buildXlsx } from './xlsxWriter';

// ---------------------------------------------------------------------------------------------
// Trip record: exports the whole trip to one Excel file.
//
//   exportTripToExcel({ authToken, trip, exportedBy })   -> reads everything, builds, downloads
//   buildTripFile({ authToken, trip, exportedBy })       -> same, but returns the file instead
//   buildTripSheets({ ... })                             -> pure: turns the data into sheets
//
// Sheets in the file: Summary, Itinerary, Bookings, Expenses, Balances, Spots, To-do
// ---------------------------------------------------------------------------------------------

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DAY_MS = 86400000;

// ---------- reading fields from database documents ----------
const sf = (doc, key) => doc.fields?.[key]?.stringValue || '';
const lf = (doc, key) =>
  (doc.fields?.[key]?.arrayValue?.values || []).map(v => v.stringValue).filter(Boolean);
const nf = (doc, key) => {
  const f = doc.fields?.[key];
  if (!f) return null;
  const v = f.doubleValue ?? f.integerValue;
  return v === undefined ? null : Number(v);
};
const bf = (doc, key) => doc.fields?.[key]?.booleanValue === true;

// ---------- dates ----------
// Excel stores a date as a number of days. This turns "2026-11-21" into that number,
// so Excel can sort and filter the dates properly (it is shown as "Sat 21 Nov 2026").
const serial = iso => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS + 25569;
};
const serialFromDate = date =>
  Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS + 25569;
const hhmm = t => (/^\d:\d\d$/.test(t || '') ? `0${t}` : t || '');
const pad = n => String(n).padStart(2, '0');
const stamp = d =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// ---------- small cell helpers ----------
const D = iso => (serial(iso) === null ? '' : { v: serial(iso), s: 'date' });
const M = n => ({ v: round2(n), s: 'money' });
const W = text => (text ? { v: text, s: 'wrap' } : '');
const H = labels => labels.map(v => ({ v, s: 'header' }));

const TRANSPORT_LABEL = { flight: 'Flight', car: 'Car', train: 'Train / Bus', ferry: 'Ferry' };

// ---------------------------------------------------------------------------------------------
// Turns the trip data into sheets. `data` holds the raw database documents, except `expenses`,
// which is already tidied up (see readExpenses below).
// ---------------------------------------------------------------------------------------------
export function buildTripSheets({ trip, exportedBy, exportedAt, data, warnings = [] }) {
  const { transport, stays, plans, spots, expenses, todos, profiles } = data;
  const base = trip.currency;

  const dayNo = iso => {
    const s = serial(iso);
    const st = serial(trip.start);
    if (s === null || st === null) return '';
    const n = Math.round(s - st) + 1;
    return n >= 1 && n <= trip.days ? n : '';
  };
  const nightsBetween = (a, b) =>
    serial(a) !== null && serial(b) !== null ? Math.max(0, Math.round(serial(b) - serial(a))) : '';
  const memberNames = profiles.map(p => sf(p, 'name')).filter(Boolean);

  // ===== Itinerary: everything in date and time order =====
  const events = [];
  plans.forEach(doc => {
    const booked = sf(doc, 'source') === 'booking';
    const kind = sf(doc, 'bookingKind');
    events.push({
      date: sf(doc, 'date'),
      time: hhmm(sf(doc, 'time')),
      rank: 2,
      order: nf(doc, 'order') ?? 1000,
      type: booked
        ? kind === 'restaurant'
          ? 'Restaurant'
          : 'Activity'
        : getCategory(sf(doc, 'category') || 'spot').label,
      item: sf(doc, 'spotName'),
      where: sf(doc, 'address'),
      conf: sf(doc, 'confirmation'),
      party: sf(doc, 'partySize'),
      who: lf(doc, 'joining').join(', '),
      notes: sf(doc, 'note'),
      status: booked ? 'Booked' : 'Planned',
    });
  });
  transport.forEach(doc => {
    const label = TRANSPORT_LABEL[sf(doc, 'type') || 'flight'] || 'Transport';
    const route = `${sf(doc, 'from')} → ${sf(doc, 'to')}`;
    const details = [sf(doc, 'provider'), sf(doc, 'reference')].filter(Boolean).join(' ');
    const common = {
      rank: 0,
      order: 0,
      item: route,
      where: details,
      conf: sf(doc, 'confirmation'),
      party: '',
      who: lf(doc, 'joining').join(', '),
      notes: sf(doc, 'notes'),
      status: 'Booked',
    };
    events.push({ ...common, date: sf(doc, 'departDate'), time: hhmm(sf(doc, 'departTime')), type: `${label} · departs` });
    if (sf(doc, 'arriveDate')) {
      events.push({ ...common, date: sf(doc, 'arriveDate'), time: hhmm(sf(doc, 'arriveTime')), type: `${label} · arrives` });
    }
  });
  stays.forEach(doc => {
    const common = {
      rank: 1,
      order: 0,
      item: sf(doc, 'name'),
      where: sf(doc, 'address'),
      conf: sf(doc, 'confirmation'),
      party: '',
      who: lf(doc, 'joining').join(', '),
      notes: sf(doc, 'notes'),
      status: 'Booked',
    };
    events.push({ ...common, date: sf(doc, 'checkIn'), time: hhmm(sf(doc, 'checkInTime')), type: 'Stay · check-in' });
    events.push({ ...common, date: sf(doc, 'checkOut'), time: hhmm(sf(doc, 'checkOutTime')), type: 'Stay · check-out' });
  });
  events.sort(
    (a, b) =>
      (a.date || '9999').localeCompare(b.date || '9999') ||
      (a.time || '99:99').localeCompare(b.time || '99:99') ||
      a.rank - b.rank ||
      a.order - b.order ||
      a.item.localeCompare(b.item)
  );

  const itinerary = {
    name: 'Itinerary',
    cols: [6, 17, 9, 22, 38, 32, 16, 8, 24, 40, 10],
    rowHeights: { 0: 30 },
    freezeRows: 1,
    filter: { rows: events.length },
    rows: [
      H(['Day', 'Date', 'Time', 'Type', 'Item', 'Details / address', 'Confirmation', 'Party', "Who's joining", 'Notes', 'Status']),
      ...events.map(e => [
        dayNo(e.date) === '' ? '' : { v: dayNo(e.date), s: 'int' },
        D(e.date),
        e.time,
        e.type,
        { v: e.item, s: 'bold' },
        W(e.where),
        e.conf,
        e.party,
        W(e.who),
        W(e.notes),
        e.status,
      ]),
    ],
  };

  // ===== Bookings: transport, stays, activities and restaurants =====
  const bookingRows = [];
  [...transport]
    .sort((a, b) => (sf(a, 'departDate') + hhmm(sf(a, 'departTime'))).localeCompare(sf(b, 'departDate') + hhmm(sf(b, 'departTime'))))
    .forEach(doc => {
      bookingRows.push([
        TRANSPORT_LABEL[sf(doc, 'type') || 'flight'] || 'Transport',
        { v: `${sf(doc, 'from')} → ${sf(doc, 'to')}`, s: 'bold' },
        sf(doc, 'provider'),
        sf(doc, 'reference'),
        D(sf(doc, 'departDate')),
        hhmm(sf(doc, 'departTime')),
        D(sf(doc, 'arriveDate')),
        hhmm(sf(doc, 'arriveTime')),
        '',
        '',
        '',
        sf(doc, 'confirmation'),
        W(lf(doc, 'joining').join(', ')),
        W(sf(doc, 'notes')),
        sf(doc, 'addedByName'),
      ]);
    });
  [...stays]
    .sort((a, b) => sf(a, 'checkIn').localeCompare(sf(b, 'checkIn')))
    .forEach(doc => {
      const n = nightsBetween(sf(doc, 'checkIn'), sf(doc, 'checkOut'));
      bookingRows.push([
        'Stay',
        { v: sf(doc, 'name'), s: 'bold' },
        '',
        '',
        D(sf(doc, 'checkIn')),
        hhmm(sf(doc, 'checkInTime')),
        D(sf(doc, 'checkOut')),
        hhmm(sf(doc, 'checkOutTime')),
        n === '' ? '' : { v: n, s: 'int' },
        W(sf(doc, 'address')),
        '',
        sf(doc, 'confirmation'),
        W(lf(doc, 'joining').join(', ')),
        W(sf(doc, 'notes')),
        sf(doc, 'addedByName'),
      ]);
    });
  const booked = plans.filter(doc => sf(doc, 'source') === 'booking');
  ['activity', 'restaurant'].forEach(kind => {
    booked
      .filter(doc => (sf(doc, 'bookingKind') || 'activity') === kind)
      .sort((a, b) => (sf(a, 'date') + hhmm(sf(a, 'time'))).localeCompare(sf(b, 'date') + hhmm(sf(b, 'time'))))
      .forEach(doc => {
        bookingRows.push([
          kind === 'restaurant' ? 'Restaurant' : 'Activity',
          { v: sf(doc, 'spotName'), s: 'bold' },
          '',
          '',
          D(sf(doc, 'date')),
          hhmm(sf(doc, 'time')),
          '',
          '',
          '',
          W(sf(doc, 'address')),
          sf(doc, 'partySize'),
          sf(doc, 'confirmation'),
          W(lf(doc, 'joining').join(', ')),
          W(sf(doc, 'note')),
          sf(doc, 'addedByName'),
        ]);
      });
  });
  const bookings = {
    name: 'Bookings',
    cols: [12, 38, 16, 14, 17, 10, 17, 10, 8, 34, 8, 16, 24, 40, 12],
    rowHeights: { 0: 30 },
    freezeRows: 1,
    filter: { rows: bookingRows.length },
    rows: [
      H(['Type', 'Name / route', 'Provider', 'Reference', 'From (date)', 'From (time)', 'To (date)', 'To (time)', 'Nights', 'Address', 'Party', 'Confirmation', "Who's on it", 'Notes', 'Added by']),
      ...bookingRows,
    ],
  };

  // ===== Expenses =====
  const sortedExpenses = [...expenses].sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  const expenseRows = sortedExpenses.map(e => {
    const personal = isPersonal(e);
    return [
      e.createdAt ? { v: serialFromDate(new Date(e.createdAt)), s: 'date' } : '',
      { v: e.what, s: 'bold' },
      e.payer,
      personal ? 'Personal' : 'Shared',
      W(e.split.join(', ')),
      e.split.length ? { v: e.split.length, s: 'int' } : '',
      M(e.amount),
      { v: e.currency, s: 'center' },
      { v: e.rate, s: 'center' },
      M(e.amountBase),
      e.split.length ? M(e.amountBase / e.split.length) : '',
      e.addedByName,
      W(e.note),
    ];
  });
  const totalSpent = expenses.reduce((s, e) => s + e.amountBase, 0);
  const lastExpenseRow = expenseRows.length + 1;
  const totalRow = [
    { v: 'Total', s: 'totalLabel' },
    ...Array.from({ length: 8 }, () => ({ v: '', s: 'totalLabel' })),
    { v: round2(totalSpent), s: 'totalMoney', f: `SUM(J2:J${Math.max(2, lastExpenseRow)})` },
    { v: '', s: 'totalLabel' },
    { v: '', s: 'totalLabel' },
    { v: '', s: 'totalLabel' },
  ];
  const expensesSheet = {
    name: 'Expenses',
    cols: [17, 30, 12, 10, 26, 8, 12, 10, 9, 16, 17, 12, 30],
    rowHeights: { 0: 30 },
    freezeRows: 1,
    filter: { rows: expenseRows.length },
    rows: [
      H(['Added on', 'Description', 'Paid by', 'Type', 'Split between', 'People', 'Amount', 'Currency', 'Rate', `Amount (${base})`, `Each share (${base})`, 'Added by', 'Note']),
      ...expenseRows,
      ...(expenseRows.length ? [totalRow] : []),
    ],
  };

  // ===== Balances: who paid and spent what, and who owes who =====
  const stats = buildStats(
    expenses.map(e => ({ payer: e.payer, split: e.split, amountBase: e.amountBase })),
    memberNames
  );
  const transfers = buildTransfers(stats);
  const personalTotal = expenses.filter(isPersonal).reduce((s, e) => s + e.amountBase, 0);
  const sharedTotal = totalSpent - personalTotal;

  const statRows = stats.map(r => [
    { v: r.name, s: 'bold' },
    M(r.paid),
    M(r.personal),
    M(r.shared),
    M(r.share),
    M(r.balance),
    Math.abs(r.balance) < 0.005 ? 'Even' : r.balance > 0 ? 'Is owed' : 'Owes',
  ]);
  const first = 4; // first data row of the people table (1-based)
  const last = first + statRows.length - 1;
  const sumCol = col => ({
    v: round2(stats.reduce((s, r) => s + (col === 'B' ? r.paid : col === 'C' ? r.personal : col === 'D' ? r.shared : col === 'E' ? r.share : r.balance), 0)),
    s: 'totalMoney',
    f: `SUM(${col}${first}:${col}${Math.max(first, last)})`,
  });
  const balanceRows = [
    [{ v: 'Who paid and spent what', s: 'title' }],
    [{ v: `Amounts in ${base}.`, s: 'text' }],
    H(['Person', 'Paid', 'Personal spending', 'Share of shared costs', 'Total spent on them', 'Balance', 'Status']),
    ...statRows,
    ...(statRows.length
      ? [[{ v: 'Total', s: 'totalLabel' }, sumCol('B'), sumCol('C'), sumCol('D'), sumCol('E'), sumCol('F'), { v: '', s: 'totalLabel' }]]
      : []),
    [],
    [{ v: 'Balance = what they paid minus what was spent on them. Plus: others owe them. Minus: they owe others.', s: 'text' }],
    [],
    [{ v: 'Who owes who (simplest way to settle up)', s: 'title' }],
    H(['From', 'To', `Amount (${base})`]),
    ...(transfers.length
      ? transfers.map(t => [{ v: t.from, s: 'bold' }, { v: t.to, s: 'bold' }, M(t.amount)])
      : [[expenses.length ? 'Everyone is settled up.' : 'No expenses recorded.']]),
  ];
  const balances = {
    name: 'Balances',
    cols: [22, 14, 18, 20, 20, 14, 12],
    rowHeights: { 2: 30, [balanceRows.length - (transfers.length || 1) - 1]: 30 },
    rows: balanceRows,
  };

  // ===== Spots =====
  const spotRows = [...spots]
    .sort(
      (a, b) =>
        getCategory(sf(a, 'category') || 'spot').label.localeCompare(getCategory(sf(b, 'category') || 'spot').label) ||
        sf(a, 'name').localeCompare(sf(b, 'name'))
    )
    .map(doc => {
      const used = plans
        .filter(
          p =>
            sf(p, 'source') !== 'booking' &&
            (sf(p, 'spotId') === doc.name || (!sf(p, 'spotId') && sf(p, 'spotName') === sf(doc, 'name')))
        )
        .map(p => sf(p, 'date'))
        .filter(Boolean)
        .sort();
      const days = [...new Set(used)].map(iso => (dayNo(iso) === '' ? iso : `Day ${dayNo(iso)}`)).join(', ');
      return [
        { v: sf(doc, 'name'), s: 'bold' },
        getCategory(sf(doc, 'category') || 'spot').label,
        W(sf(doc, 'address')),
        W(sf(doc, 'note')),
        days,
        sf(doc, 'createdByName'),
      ];
    });
  const spotsSheet = {
    name: 'Spots',
    cols: [32, 14, 36, 44, 22, 14],
    rowHeights: { 0: 30 },
    freezeRows: 1,
    filter: { rows: spotRows.length },
    rows: [H(['Spot', 'Category', 'Address', 'Notes', 'Used on', 'Added by']), ...spotRows],
  };

  // ===== To-do =====
  const todoList = todos
    .map(doc => {
      const people = lf(doc, 'assignees');
      const old = sf(doc, 'assignee');
      return {
        text: sf(doc, 'text'),
        done: bf(doc, 'done'),
        who: (people.length ? people : old ? [old] : []).join(', '),
        due: sf(doc, 'due'),
        addedBy: sf(doc, 'addedByName'),
        doneBy: sf(doc, 'doneByName'),
        createdAt: sf(doc, 'createdAt'),
      };
    })
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.due || '9999').localeCompare(b.due || '9999') || a.createdAt.localeCompare(b.createdAt));
  const todoSheet = {
    name: 'To-do',
    cols: [40, 8, 22, 16, 14, 14],
    rowHeights: { 0: 30 },
    freezeRows: 1,
    filter: { rows: todoList.length },
    rows: [
      H(['Task', 'Done', 'Who', 'Due', 'Added by', 'Done by']),
      ...todoList.map(t => [{ v: t.text, s: 'wrap' }, { v: t.done ? '✓' : '', s: 'center' }, t.who, D(t.due), t.addedBy, t.doneBy]),
    ],
  };

  // ===== Summary (first sheet) =====
  const L = text => ({ v: text, s: 'label' });
  const doneCount = todoList.filter(t => t.done).length;
  const summaryRows = [
    [{ v: trip.name || 'Trip', s: 'title' }],
    [],
    [L('Destination'), trip.destination || ''],
    [L('Start'), D(trip.start)],
    [L('End'), D(trip.end)],
    [L('Days'), { v: trip.days, s: 'leftInt' }],
    [L('Trip currency'), base],
    [L('Travellers'), W(memberNames.join(', '))],
    [],
    [L('Itinerary items'), { v: events.length, s: 'leftInt' }],
    [L('Bookings'), { v: bookingRows.length, s: 'leftInt' }],
    [L('Saved spots'), { v: spotRows.length, s: 'leftInt' }],
    [L('Expenses'), { v: expenseRows.length, s: 'leftInt' }],
    [L('To-do items'), `${doneCount} done of ${todoList.length}`],
    [],
    [L(`Total spent (${base})`), { v: round2(totalSpent), s: 'leftMoney' }],
    [L('  of which shared'), { v: round2(sharedTotal), s: 'leftMoney' }],
    [L('  of which personal'), { v: round2(personalTotal), s: 'leftMoney' }],
    [],
    [L('Exported on'), stamp(exportedAt)],
    [L('Exported by'), exportedBy || ''],
    ...warnings.map((w, i) => [L(i === 0 ? 'Notes' : ''), W(w)]),
  ];
  const summary = { name: 'Summary', cols: [24, 60], rows: summaryRows };

  return [summary, itinerary, bookings, expensesSheet, balances, spotsSheet, todoSheet];
}

// ---------------------------------------------------------------------------------------------
// Reading the database
// ---------------------------------------------------------------------------------------------

// Reads a whole collection, page by page (the database sends at most 300 at a time)
async function listAll(collection, authToken) {
  const docs = [];
  let token = '';
  for (let page = 0; page < 30; page += 1) {
    const url = `${FIRESTORE_BASE}/${collection}?pageSize=300${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`;
    const res = await firestoreFetch(url, authToken);
    const data = await res.json();
    docs.push(...(data.documents || []));
    token = data.nextPageToken || '';
    if (!token) break;
  }
  return docs;
}

// Expenses saved before the trip currency changed are converted, the same way the Expenses page
// does it (live rate, or the last saved rate when offline).
async function readExpenses(docs, base, warnings) {
  const list = docs.map(doc => {
    const amount = nf(doc, 'amount') ?? 0;
    const rate = nf(doc, 'rate') ?? 1;
    return {
      what: sf(doc, 'what'),
      amount,
      currency: sf(doc, 'currency') || LEGACY_BASE,
      rate,
      amountBase: nf(doc, 'amountBase') ?? amount * rate,
      baseCurrency: sf(doc, 'baseCurrency') || LEGACY_BASE,
      payer: sf(doc, 'payer'),
      split: lf(doc, 'split'),
      addedByName: sf(doc, 'addedByName'),
      createdAt: doc.createTime || '',
      note: '',
    };
  });

  const others = [...new Set(list.map(e => e.baseCurrency).filter(c => c && c !== base))];
  const rates = {};
  await Promise.all(
    others.map(async code => {
      const { rate } = await getRate(code, base);
      if (rate) rates[code] = rate;
    })
  );

  return list.map(e => {
    if (e.baseCurrency === base) return e;
    if (e.currency === base) {
      return { ...e, amountBase: e.amount, note: `Was recorded in ${e.baseCurrency}` };
    }
    const r = rates[e.baseCurrency];
    if (r) {
      return { ...e, amountBase: e.amountBase * r, note: `Converted from ${e.baseCurrency} at ${Number(r.toPrecision(5))}` };
    }
    warnings.push(`One or more expenses were recorded in ${e.baseCurrency} and could not be converted to ${base} (no exchange rate was available), so they are shown unconverted.`);
    return { ...e, note: `Not converted (recorded in ${e.baseCurrency})` };
  });
}

const safeFileName = name =>
  String(name || 'Trip')
    .replace(/[\\/:*?"<>|]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60) || 'Trip';

// Reads everything and builds the file. Returns { bytes, filename, counts }.
export async function buildTripFile({ authToken, trip, exportedBy }) {
  const warnings = [];
  const base = trip.currency;

  const [transport, stays, plans, spots, expenseDocs, profiles] = await Promise.all([
    listAll('transport', authToken),
    listAll('stays', authToken),
    listAll('plans', authToken),
    listAll('spots', authToken),
    listAll('expenses', authToken),
    listAll('profiles', authToken),
  ]);

  let todos = [];
  try {
    todos = await listAll('todos', authToken);
  } catch (error) {
    if (String(error.message).includes('(403)')) {
      warnings.push('The to-do list was not exported because the database rule for it has not been added yet.');
    } else {
      throw error;
    }
  }

  const expenses = await readExpenses(expenseDocs, base, warnings);
  const exportedAt = new Date();

  const sheets = buildTripSheets({
    trip,
    exportedBy,
    exportedAt,
    data: { transport, stays, plans, spots, expenses, todos, profiles },
    warnings,
  });
  const bytes = buildXlsx(sheets);

  const day = `${exportedAt.getFullYear()}-${pad(exportedAt.getMonth() + 1)}-${pad(exportedAt.getDate())}`;
  return {
    bytes,
    filename: `${safeFileName(trip.name)}-trip-record-${day}.xlsx`,
    counts: {
      itinerary: sheets[1].rows.length - 1,
      bookings: sheets[2].rows.length - 1,
      expenses: expenses.length,
      spots: spots.length,
      todos: todos.length,
    },
  };
}

// Reads everything, builds the Excel file and saves it to this device (browser download)
export async function exportTripToExcel({ authToken, trip, exportedBy }) {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    throw new Error('Export to Excel works in the web version for now. Open the app in your browser to export.');
  }

  const file = await buildTripFile({ authToken, trip, exportedBy });

  const blob = new Blob([file.bytes], { type: XLSX_TYPE });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);

  return { filename: file.filename, counts: file.counts };
}
