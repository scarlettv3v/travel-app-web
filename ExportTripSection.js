import React, { useState } from 'react';
import { Text, View, StyleSheet, TouchableOpacity, Platform } from 'react-native';
import { useTrip } from './trip';
import { exportTripToExcel, DEFAULT_EXTRA_CURRENCY } from './tripExport';

// A "Trip record" block with one button that saves the whole trip to an Excel file.
// Put it inside the Trip settings card on the Profile page:
//     <ExportTripSection authToken={authToken} profile={profile} />
//
// Money in the file is shown in the trip's local currency AND a second currency.
// The second currency is HKD. To change it, pass extraCurrency="TWD" (any currency code),
// or change DEFAULT_EXTRA_CURRENCY at the top of tripExport.js.

const C = {
  ink: '#263a48',
  muted: '#526873',
  line: '#b6cfc3',
  button: '#ffffff', // button fill
  buttonText: '#263a48', // button text
  ok: '#395a53',
  error: '#973c39',
};

export default function ExportTripSection({ authToken, profile, extraCurrency = DEFAULT_EXTRA_CURRENCY }) {
  const trip = useTrip();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  const second = String(extraCurrency || '').toUpperCase();
  const both = second && second !== trip.currency ? `${trip.currency} and ${second}` : trip.currency;

  const run = async () => {
    setBusy(true);
    setFailed(false);
    setMessage('Collecting your trip...');
    try {
      const result = await exportTripToExcel({
        authToken,
        trip: {
          name: trip.name,
          destination: trip.destination,
          start: trip.start,
          end: trip.end,
          days: trip.days.length,
          currency: trip.currency,
        },
        exportedBy: profile.name,
        extraCurrency,
      });
      const c = result.counts;
      setMessage(
        `Saved ${result.filename}\n${c.itinerary} itinerary items · ${c.bookings} bookings · ${c.expenses} expenses · ${c.spots} spots · ${c.todos} to-dos\nAmounts in ${result.currencies.join(' and ')}`
      );
    } catch (error) {
      setFailed(true);
      const own = String(error.message || '').startsWith('Export to Excel works');
      if (!own) console.error('Error exporting trip:', error);
      setMessage(own ? error.message : 'Could not export the trip. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View>
      <View style={s.divider} />
      <Text style={s.label}>📊 Trip record</Text>
      <Text style={s.sub}>
        Saves the itinerary, bookings, expenses, spots and to-dos as one Excel file to keep after the
        trip. Amounts are shown in {both}.
      </Text>

      <TouchableOpacity style={[s.button, busy && { opacity: 0.5 }]} onPress={run} disabled={busy}>
        <Text style={s.buttonText}>{busy ? 'Exporting...' : 'Export trip to Excel'}</Text>
      </TouchableOpacity>

      {message ? <Text style={[s.msg, failed && { color: C.error }]}>{message}</Text> : null}
      {Platform.OS !== 'web' ? (
        <Text style={s.sub}>Open the app in your browser to export.</Text>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  divider: { height: 2, backgroundColor: C.line, marginVertical: 20 },
  label: { color: C.ink, fontSize: 14, fontWeight: '800', marginBottom: 2 },
  sub: { color: C.muted, fontSize: 14, marginTop: 2 },
  button: {
    alignSelf: 'flex-start',
    backgroundColor: C.button,
    borderWidth: 2,
    borderColor: C.ink,
    borderRadius: 999,
    paddingVertical: 8,
    paddingHorizontal: 16,
    marginTop: 10,
  },
  buttonText: { color: C.buttonText, fontWeight: '800', fontSize: 14 },
  msg: { color: C.ok, fontWeight: '700', marginTop: 10 },
});