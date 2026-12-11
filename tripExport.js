import { Platform } from 'react-native';
import { firestoreFetch, FIRESTORE_BASE } from './firestore';
import { getRate } from './offline';
import { getCategory } from './categories';
import { BASE_CURRENCY as LEGACY_BASE } from './expenseOptions';
import { isPersonal, buildStats } from './expenseStats';
import { buildXlsx, colLetters } from './xlsxWriter';

// ---------------------------------------------------------------------------------------------
// Trip record: exports the whole trip to one Excel file.
//
//   exportTripToExcel({ authToken, trip, exportedBy, extraCurrency })
//   buildTripFile({ ... })     same, but returns the file instead of downloading it
//   buildTripSheets({ ... })   pure: turns the data into sheets
//
// Money is shown in TWO currencies: the trip's local currency (for example NZD) and a second
// currency (HKD by default). extraCurrency picks the second one. If it is the same as the trip
// currency, or no exchange rate can be found, the file only has the trip currency.
//
// The rate into the second currency is chosen PER EXPENSE, the same way the app does it:
//   paid in the second currency   -> its exact amount (never converted)
//   has its own rate in the app   -> that rate (the one typed when the item was added)
//   anything else                 -> the Default rate on the Summary sheet (the live rate)
//
// The Expenses sheet is LIVE: amounts, shares, types and the second-currency columns are Excel
// formulas, and the Balances and Summary sheets are formulas that read from it. Edit an amount,
// a rate, who paid or who it was split between, and everything else updates.
//
// Sheets in the file: Summary, Itinerary, Bookings, Expenses, Balances, Spots, To-do
// ---------------------------------------------------------------------------------------------

export const DEFAULT_EXTRA_CURRENCY = 'HKD';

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
// which is already tidied up (see readExpenses below): every expense has amount, rateUsed (the
// rate to the trip currency), amountBase = amount x rateUsed, and, when there is a second
// currency, rateExtra, ownRate (true when the item has its own rate) and amountExtra.
// `extra` is { code: 'HKD', rate: 4.8 } or null.
// ---------------------------------------------------------------------------------------------
export function buildTripSheets({ trip, exportedBy, exportedAt, data, extra = null, warnings = [] }) {
  const { transport, stays, plans, spots, expenses, todos, profiles } = data;
  const base = trip.currency;
  const xc = extra ? extra.code : '';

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

  // ===== Where things sit on the Expenses sheet (the Summary and Balances formulas point here) =====
  // Row 1 = headers, rows 2..N+1 = expenses, row N+2 = a BLANK row, row N+3 = totals.
  // The formulas read rows 2..N+2, so a row inserted above the blank row is picked up automatically.
  const sortedExpenses = [...expenses].sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  const N = sortedExpenses.length;
  const R = N + 2; // last row the formulas read (the blank row)
  const totalRowNo = N + 3;
  const col = c => `Expenses!$${c}$2:$${c}$${R}`; // a whole column of the expense table

  const totalSpent = sortedExpenses.reduce((s, e) => s + e.amountBase, 0);
  const personalTotal = sortedExpenses.filter(isPersonal).reduce((s, e) => s + e.amountBase, 0);
  const totalSpentX = extra ? sortedExpenses.reduce((s, e) => s + e.amountExtra, 0) : 0;
  const personalTotalX = extra ? sortedExpenses.filter(isPersonal).reduce((s, e) => s + e.amountExtra, 0) : 0;
  const ownCount = extra ? sortedExpenses.filter(e => e.ownRate).length : 0;
  const exactCount = extra ? sortedExpenses.filter(e => e.currency === xc).length : 0;
  const doneCount = todoList.filter(t => t.done).length;

  // ===== Summary (first sheet) =====
  const L = text => ({ v: text, s: 'label' });
  const left = n => ({ v: round2(n), s: 'leftMoney' });
  const leftF = (n, f) => ({ v: round2(n), s: 'leftMoney', f });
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
    [L('Expenses'), { v: N, s: 'leftInt', f: `COUNT(${col('G')})` }],
    [L('To-do items'), `${doneCount} done of ${todoList.length}`],
    [],
    [L(`Total spent (${base})`), leftF(totalSpent, `Expenses!$J$${totalRowNo}`)],
    [L('  of which shared'), leftF(totalSpent - personalTotal, `SUMIFS(${col('J')},${col('D')},"Shared")`)],
    [L('  of which personal'), leftF(personalTotal, `SUMIFS(${col('J')},${col('D')},"Personal")`)],
    ...(extra
      ? [
          [],
          [L(`Total spent (${xc})`), leftF(totalSpentX, `Expenses!$M$${totalRowNo}`)],
          [L('  of which shared'), leftF(totalSpentX - personalTotalX, `SUMIFS(${col('M')},${col('D')},"Shared")`)],
          [L('  of which personal'), leftF(personalTotalX, `SUMIFS(${col('M')},${col('D')},"Personal")`)],
          [L(`Default rate (1 ${base} = ? ${xc})`), { v: extra.rate, s: 'leftInRate' }],
          [
            L(''),
            {
              v: `Used for expenses with no rate of their own that were not paid in ${xc}. Change it here to update them all.`,
              s: 'hint',
            },
          ],
          [L(`How the ${xc} amounts are worked out`), { v: `${exactCount} paid in ${xc} (exact amount) · ${ownCount} with their own rate (blue in Expenses) · ${N - exactCount - ownCount} using the default rate`, s: 'text' }],
        ]
      : []),
    [],
    [L('Exported on'), stamp(exportedAt)],
    [L('Exported by'), exportedBy || ''],
    [L('Editing'), { v: 'Blue cells in the Expenses sheet are inputs you can change. Everything else is calculated, and the Balances sheet updates by itself.', s: 'hint' }],
    ...warnings.map((w, i) => [L(i === 0 ? 'Notes' : ''), W(w)]),
  ];
  const summary = { name: 'Summary', cols: [34, 60], rows: summaryRows };
  const rateRowNo = extra ? summaryRows.findIndex(r => r[0] && typeof r[0].v === 'string' && r[0].v.startsWith('Default rate')) + 1 : 0;

  // ===== Expenses: a live table. Blue cells are inputs, black cells are formulas =====
  const expenseRows = sortedExpenses.map((e, i) => {
    const r = i + 2;
    const people = e.split.length;

    // The rate into the second currency, chosen per expense:
    //   paid in the second currency -> the inverse of its rate to the trip currency (exact amount)
    //   has its own rate            -> that rate as a BLUE typed number (not a formula)
    //   otherwise                   -> the Default rate on the Summary sheet
    let rateCell = null;
    if (extra) {
      if (e.currency === xc) {
        rateCell = { v: e.rateExtra, s: 'rate', f: `IF(I${r}>0,1/I${r},0)` };
      } else if (e.ownRate) {
        rateCell = { v: e.rateExtra, s: 'inRate' };
      } else {
        rateCell = { v: e.rateExtra, s: 'rate', f: `Summary!$B$${rateRowNo}` };
      }
    }

    return [
      e.createdAt ? { v: serialFromDate(new Date(e.createdAt)), s: 'date' } : '',
      { v: e.what, s: 'bold' },
      { v: e.payer, s: 'inText' }, // C: paid by
      {
        v: isPersonal(e) ? 'Personal' : 'Shared',
        s: 'text',
        f: `IF(F${r}=1,IF(TRIM(E${r})=TRIM(C${r}),"Personal","Shared"),"Shared")`,
      }, // D: type
      { v: e.split.join(', '), s: 'inWrap' }, // E: split between
      { v: people, s: 'int', f: `IF(TRIM(E${r})="",0,LEN(E${r})-LEN(SUBSTITUTE(E${r},",",""))+1)` }, // F: people
      { v: e.amount, s: 'inMoney' }, // G: amount
      { v: e.currency, s: 'center' }, // H: currency
      { v: e.rateUsed, s: 'inRate' }, // I: rate to the trip currency
      { v: e.amountBase, s: 'money', f: `G${r}*I${r}` }, // J: amount in the trip currency
      { v: people ? e.amountBase / people : 0, s: 'money', f: `IF(F${r}>0,J${r}/F${r},0)` }, // K: each share
      ...(extra
        ? [
            rateCell, // L
            { v: e.amountExtra, s: 'money', f: `J${r}*L${r}` }, // M
            { v: people ? e.amountExtra / people : 0, s: 'money', f: `IF(F${r}>0,M${r}/F${r},0)` }, // N
          ]
        : []),
      e.addedByName,
      W(e.note),
    ];
  });
  const blank = { v: '', s: 'totalLabel' };
  const hintRow = [
    '',
    { v: '↑ Add new expenses above this blank row (insert a row, then copy the formulas from the row above)', s: 'hint' },
  ];
  const totalRow = [
    { v: 'Total', s: 'totalLabel' },
    ...Array.from({ length: 8 }, () => blank), // B to I
    { v: round2(totalSpent), s: 'totalMoney', f: `SUM(J2:J${R})` }, // J
    blank, // K
    ...(extra ? [blank, { v: round2(totalSpentX), s: 'totalMoney', f: `SUM(M2:M${R})` }, blank] : []), // L, M, N
    blank,
    blank,
  ];
  const expensesSheet = {
    name: 'Expenses',
    cols: [17, 30, 12, 10, 26, 8, 12, 10, 12, 17, 17, ...(extra ? [15, 17, 17] : []), 12, 32],
    rowHeights: { 0: 30 },
    freezeRows: 1,
    filter: { rows: N },
    rows: [
      H([
        'Added on', 'Description', 'Paid by', 'Type', 'Split between', 'People', 'Amount', 'Currency',
        `Rate (to ${base})`, `Amount (${base})`, `Each share (${base})`,
        ...(extra ? [`Rate (${base} → ${xc})`, `Amount (${xc})`, `Each share (${xc})`] : []),
        'Added by', 'Note',
      ]),
      ...expenseRows,
      hintRow,
      totalRow,
    ],
  };

  // ===== Balances: live formulas that read the Expenses sheet =====
  // The people are listed as at the export. Their numbers are formulas, so editing the Expenses
  // sheet changes them.
  const people = buildStats(
    sortedExpenses.map(e => ({ payer: e.payer, split: e.split, amountBase: e.amountBase })),
    memberNames
  ).map(r => r.name);

  const tables = [
    { code: base, amt: 'J', share: 'K', key: 'amountBase' },
    ...(extra ? [{ code: xc, amt: 'M', share: 'N', key: 'amountExtra' }] : []),
  ];

  const balanceRows = [];
  const headerRows = [];
  const placed = []; // where each currency's table sits, for the grids further down

  tables.forEach(c => {
    const stats = buildStats(
      sortedExpenses.map(e => ({ payer: e.payer, split: e.split, amountBase: e[c.key] })),
      people
    );
    balanceRows.push([{ v: `Who paid and spent what (${c.code})`, s: 'title' }]);
    balanceRows.push([{ v: `Amounts in ${c.code}. Calculated from the Expenses sheet, so they change when you edit it.`, s: 'text' }]);
    headerRows.push(balanceRows.length);
    balanceRows.push(
      H(['Person', 'Paid', 'Personal spending', 'Share of shared costs', 'Total spent on them', 'Balance', 'Status', 'Owes', 'Owes (running total)', 'Is owed', 'Is owed (running total)'])
    );
    const first = balanceRows.length + 1; // sheet row number of the first person
    let cumOwes = 0;
    let cumOwed = 0;
    const work = [];
    stats.forEach((p, i) => {
      const r = first + i;
      const owes = p.balance < -0.005 ? -p.balance : 0;
      const owed = p.balance > 0.005 ? p.balance : 0;
      cumOwes += owes;
      cumOwed += owed;
      work.push({ row: r, owes, cumOwes, owed, cumOwed });
      balanceRows.push([
        { v: p.name, s: 'bold' },
        { v: round2(p.paid), s: 'money', f: `SUMIFS(${col(c.amt)},${col('C')},$A${r})` },
        { v: round2(p.personal), s: 'money', f: `SUMIFS(${col(c.amt)},${col('C')},$A${r},${col('D')},"Personal")` },
        {
          v: round2(p.shared),
          s: 'money',
          f: `SUMPRODUCT((${col('D')}="Shared")*ISNUMBER(FIND(","&$A${r}&",",","&SUBSTITUTE(${col('E')},", ",",")&","))*${col(c.share)})`,
        },
        { v: round2(p.share), s: 'money', f: `C${r}+D${r}` },
        { v: round2(p.balance), s: 'money', f: `B${r}-E${r}` },
        {
          v: Math.abs(p.balance) < 0.005 ? 'Even' : p.balance > 0 ? 'Is owed' : 'Owes',
          s: 'text',
          f: `IF(ABS(F${r})<0.005,"Even",IF(F${r}>0,"Is owed","Owes"))`,
        },
        { v: round2(owes), s: 'money', f: `IF(F${r}<-0.005,-F${r},0)` },
        { v: round2(cumOwes), s: 'money', f: `SUM(H$${first}:H${r})` },
        { v: round2(owed), s: 'money', f: `IF(F${r}>0.005,F${r},0)` },
        { v: round2(cumOwed), s: 'money', f: `SUM(J$${first}:J${r})` },
      ]);
    });
    const last = first + stats.length - 1;
    if (stats.length) {
      const total = (letter, pick) => ({
        v: round2(stats.reduce((s, p) => s + pick(p), 0)),
        s: 'totalMoney',
        f: `SUM(${letter}${first}:${letter}${last})`,
      });
      balanceRows.push([
        { v: 'Total', s: 'totalLabel' },
        total('B', p => p.paid),
        total('C', p => p.personal),
        total('D', p => p.shared),
        total('E', p => p.share),
        total('F', p => p.balance),
        blank,
        { v: round2(cumOwes), s: 'totalMoney', f: `SUM(H${first}:H${last})` },
        blank,
        { v: round2(cumOwed), s: 'totalMoney', f: `SUM(J${first}:J${last})` },
        blank,
      ]);
    }
    placed.push({ ...c, stats, work, first });
    balanceRows.push([]);
  });

  balanceRows.push([{ v: 'Balance = what they paid minus what was spent on them. Plus: others owe them. Minus: they owe others.', s: 'hint' }]);
  balanceRows.push([{ v: 'Columns H to K are workings for the "Who pays whom" grids below. People are listed as at the export.', s: 'hint' }]);
  balanceRows.push([]);

  // "Who pays whom": a grid. The person in the row pays the person in the column. Each amount is
  // worked out from the running totals in columns I and K (they are placed one after another, so
  // the first people who owe pay the first people who are owed), and it updates with the sheet.
  placed.forEach(t => {
    if (!t.stats.length) return;
    balanceRows.push([{ v: `Who pays whom (${t.code}, simplest way to settle up)`, s: 'title' }]);
    balanceRows.push([{ v: 'Read across: the person in the row pays the person in the column.', s: 'hint' }]);
    headerRows.push(balanceRows.length);
    balanceRows.push([
      { v: 'Pays ↓   receives →', s: 'header' },
      ...t.work.map((w, j) => ({ v: t.stats[j].name, s: 'header', f: `$A${w.row}` })),
      { v: 'Total to pay', s: 'header' },
    ]);
    const gridFirst = balanceRows.length + 1;
    t.work.forEach((wi, i) => {
      const cells = t.work.map(wj => {
        const value = round2(
          Math.max(0, Math.min(wi.cumOwes, wj.cumOwed) - Math.max(wi.cumOwes - wi.owes, wj.cumOwed - wj.owed))
        );
        return {
          v: value,
          s: 'matrix',
          f: `ROUND(MAX(0,MIN($I${wi.row},$K${wj.row})-MAX($I${wi.row}-$H${wi.row},$K${wj.row}-$J${wj.row})),2)`,
        };
      });
      const rowNo = gridFirst + i;
      balanceRows.push([
        { v: t.stats[i].name, s: 'bold', f: `$A${wi.row}` },
        ...cells,
        { v: round2(cells.reduce((s, c) => s + c.v, 0)), s: 'money', f: `SUM(B${rowNo}:${colLetters(t.work.length)}${rowNo})` },
      ]);
    });
    balanceRows.push([]);
  });

  if (extra) {
    balanceRows.push([
      {
        v: `${xc} figures use each expense's own amount when it was paid in ${xc}, its own rate when it has one, and the Default rate (Summary sheet) for the rest, so the two currencies can differ slightly in who owes what.`,
        s: 'hint',
      },
    ]);
  }
  const balances = {
    name: 'Balances',
    cols: [22, 14, 18, 20, 20, 14, 12, 12, 18, 12, 20],
    rowHeights: Object.fromEntries(headerRows.map(r => [r, 30])),
    rows: balanceRows,
  };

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

const tidy = n => Number(Number(n).toPrecision(10));

// Tidies the expenses and works out, for each one, the rate that turns its amount into the trip
// currency (rateUsed). That is the rate saved with the expense, the one you typed or the live one
// the app filled in, exactly as the Expenses page uses it.
// Each expense also keeps its OWN rate into another currency (altCurrency / altRate), if one was
// typed when it was added.
// Expenses saved before the trip currency changed are converted the way the Expenses page does it
// (live rate, or the last saved rate when offline), and the rate shown is the one that was used.
async function readExpenses(docs, base, warnings) {
  const list = docs.map(doc => {
    const amount = nf(doc, 'amount') ?? 0;
    const storedBase = nf(doc, 'amountBase');
    const rawRate = nf(doc, 'rate');
    const rate = rawRate ?? (amount > 0 && storedBase !== null ? storedBase / amount : 1);
    return {
      what: sf(doc, 'what'),
      amount,
      currency: sf(doc, 'currency') || LEGACY_BASE,
      rate,
      baseCurrency: sf(doc, 'baseCurrency') || LEGACY_BASE,
      payer: sf(doc, 'payer'),
      split: lf(doc, 'split'),
      altCurrency: sf(doc, 'altCurrency').toUpperCase(),
      altRate: nf(doc, 'altRate') ?? 0,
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
    let rateUsed;
    let note = '';
    if (e.baseCurrency === base) {
      rateUsed = e.rate;
    } else if (e.currency === base) {
      rateUsed = 1;
    } else if (rates[e.baseCurrency]) {
      rateUsed = tidy(e.rate * rates[e.baseCurrency]);
    } else {
      rateUsed = e.rate;
      note = `No exchange rate found to convert from ${e.baseCurrency}, so this is not converted`;
      warnings.push(
        `One or more expenses were recorded in ${e.baseCurrency} and could not be converted to ${base} (no exchange rate was available), so they are shown unconverted.`
      );
    }
    return { ...e, rateUsed, amountBase: e.amount * rateUsed, note };
  });
}

const safeFileName = name =>
  String(name || 'Trip')
    .replace(/[\\/:*?"<>|]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60) || 'Trip';

// Reads everything and builds the file. Returns { bytes, filename, counts, currencies }.
export async function buildTripFile({ authToken, trip, exportedBy, extraCurrency = DEFAULT_EXTRA_CURRENCY }) {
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

  // The second currency. The rate for each expense is chosen the same way the app does it:
  //   paid in that currency          -> its exact amount
  //   its own rate for that currency -> that rate
  //   anything else                  -> one live rate from the trip currency (the Default rate)
  let extra = null;
  const code = String(extraCurrency || '').toUpperCase();
  if (code && code !== base) {
    const { rate, cached } = await getRate(base, code);
    const hasOwn = e => e.altRate > 0 && e.altCurrency === code;
    // without a live rate the second currency is only possible when every expense is covered
    const covered = expenses.length > 0 && expenses.every(e => e.currency === code || hasOwn(e));

    if (rate || covered) {
      extra = { code, rate: rate || 0 };
      expenses.forEach(e => {
        if (e.currency === code) {
          e.rateExtra = e.rateUsed > 0 ? 1 / e.rateUsed : 0;
          e.ownRate = false;
        } else if (hasOwn(e)) {
          e.rateExtra = e.altRate;
          e.ownRate = true;
        } else {
          e.rateExtra = rate || 0;
          e.ownRate = false;
        }
        e.amountExtra = e.amountBase * e.rateExtra;
      });
      if (!rate) {
        warnings.push(`No live ${base} to ${code} rate was available. Every expense was paid in ${code} or has its own rate, so the ${code} amounts are still correct. The Default rate on the Summary sheet is empty.`);
      } else if (cached) {
        warnings.push(`The ${code} amounts that have no rate of their own use the last saved exchange rate, because no live rate was available.`);
      }
    } else {
      warnings.push(`The ${code} amounts were not added because no exchange rate for ${base} to ${code} was available. Export again when you are online.`);
    }
  }

  const exportedAt = new Date();
  const sheets = buildTripSheets({
    trip,
    exportedBy,
    exportedAt,
    data: { transport, stays, plans, spots, expenses, todos, profiles },
    extra,
    warnings,
  });
  const bytes = buildXlsx(sheets);

  const day = `${exportedAt.getFullYear()}-${pad(exportedAt.getMonth() + 1)}-${pad(exportedAt.getDate())}`;
  return {
    bytes,
    filename: `${safeFileName(trip.name)}-trip-record-${day}.xlsx`,
    currencies: extra ? [base, extra.code] : [base],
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
export async function exportTripToExcel({ authToken, trip, exportedBy, extraCurrency = DEFAULT_EXTRA_CURRENCY }) {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    throw new Error('Export to Excel works in the web version for now. Open the app in your browser to export.');
  }

  const file = await buildTripFile({ authToken, trip, exportedBy, extraCurrency });

  const blob = new Blob([file.bytes], { type: XLSX_TYPE });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);

  return { filename: file.filename, counts: file.counts, currencies: file.currencies };
}