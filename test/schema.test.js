'use strict';

// Kører supabase/schema.sql i en rigtig Postgres (PGlite) og tester reglerne.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const schema = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8');
const DAY = '2026-10-09'; // torsdag

const PLAYERS = ['Rolf', 'Anne', 'Bo', 'Cecilie', 'Dorte', 'Henrik', 'Dennis', 'Emil', 'Frida', 'Gitte'];

async function setup(settings = {}) {
  const db = new PGlite();
  await db.exec(`create role anon nologin; create role authenticated nologin;`);
  await db.exec(schema);
  for (const name of PLAYERS) await db.query('insert into players (name) values ($1)', [name]);
  // Fast "nu": torsdag 9. okt 2026 kl. 10:05 lokal tid.
  await db.exec(`create or replace function public._bt_now() returns timestamp language sql stable
                 as $$ select timestamp '2026-10-09 10:05' $$;`);
  for (const [k, v] of Object.entries(settings)) {
    await db.query(`update settings set ${k} = $1`, [v]);
  }
  await db.exec('set role anon'); // test som en anonym browser
  const rpc = async (fn, args) => {
    const keys = Object.keys(args);
    const sql = `select ${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
    return (await db.query(sql, Object.values(args))).rows[0].r;
  };
  const book = (start, name, players = [], date = DAY) =>
    rpc('book_slot', { p_date: date, p_start: start, p_name: name, p_players: players });
  return { db, rpc, book };
}

test('kan booke en double med fire spillere', async () => {
  const { book, db } = await setup();
  const res = await book('10:20', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  assert.deepEqual(res.booking.seats, ['Rolf', 'Anne', 'Bo', 'Cecilie']);
  assert.equal(res.booking.start, '10:20');
  assert.ok(res.owner_token);
  assert.equal(res.seat_tokens.length, 4);
  const rows = (await db.query('select * from bookings')).rows;
  assert.equal(rows.length, 1);
});

test('samme tid kan ikke dobbeltbookes', async () => {
  const { book } = await setup();
  await book('11:00', 'Rolf');
  await assert.rejects(book('11:00', 'Anne'), /lige blevet booket/);
});

test('afviser passerede, skæve og for fjerne tider', async () => {
  const { book } = await setup();
  await assert.rejects(book('09:00', 'Rolf'), /passeret/);
  await assert.rejects(book('10:10', 'Rolf'), /Ugyldigt tidspunkt/);
  await assert.rejects(book('17:50', 'Rolf'), /Ugyldigt tidspunkt/);
  await assert.rejects(book('07:40', 'Rolf'), /Ugyldigt tidspunkt/);
  await assert.rejects(book('10:20', 'Rolf', [], '2026-10-08'), /Datoen er passeret/);
  await assert.rejects(book('10:20', 'Rolf', [], '2026-12-01'), /dage frem/);
  await assert.rejects(book('10:20', 'Rolf', [], '2026-10-10'), /weekenden/);
  await assert.rejects(book('10:20', '   '), /navn/);
  await assert.rejects(book('10:20', 'x'.repeat(41)), /40 tegn/);
});

test('den igangværende tid kan stadig bookes', async () => {
  const { book } = await setup();
  assert.equal((await book('10:00', 'Rolf')).booking.start, '10:00');
});

test('weekender kan slås til', async () => {
  const { book } = await setup({ weekends: true });
  assert.ok(await book('10:20', 'Rolf', [], '2026-10-10'));
});

test('andre kan tilmelde sig tomme pladser', async () => {
  const { book, rpc } = await setup();
  const { booking } = await book('12:00', 'Rolf', ['Anne']);
  const joined = await rpc('join_seat', { p_id: booking.id, p_seat: 2, p_name: 'Bo' });
  assert.deepEqual(joined.booking.seats, ['Rolf', 'Anne', 'Bo', null]);
  assert.ok(joined.seat_token);
  await assert.rejects(rpc('join_seat', { p_id: booking.id, p_seat: 2, p_name: 'Cecilie' }), /taget/);
  await assert.rejects(rpc('join_seat', { p_id: booking.id, p_seat: 3, p_name: 'bo' }), /allerede med/);
  await assert.rejects(rpc('join_seat', { p_id: booking.id, p_seat: 7, p_name: 'Dorte' }), /Ugyldig plads/);
});

test('man kan kun forlade sin egen plads, og tom booking forsvinder', async () => {
  const { book, rpc, db } = await setup();
  const { booking, seat_tokens } = await book('13:00', 'Rolf');
  const { seat_token } = await rpc('join_seat', { p_id: booking.id, p_seat: 1, p_name: 'Anne' });
  await assert.rejects(rpc('leave_seat', { p_id: booking.id, p_seat: 0, p_token: seat_token }), /kun fjerne dig selv/);
  await assert.rejects(rpc('leave_seat', { p_id: booking.id, p_seat: 0, p_token: null }), /kun fjerne dig selv/);
  await rpc('leave_seat', { p_id: booking.id, p_seat: 1, p_token: seat_token });
  const res = await rpc('leave_seat', { p_id: booking.id, p_seat: 0, p_token: seat_tokens[0] });
  assert.equal(res.booking, null);
  assert.equal((await db.query('select * from bookings')).rows.length, 0);
});

test('bookeren kan fjerne andre fra sin booking', async () => {
  const { book, rpc } = await setup();
  const { booking, owner_token } = await book('13:20', 'Rolf', ['Anne']);
  const res = await rpc('leave_seat', { p_id: booking.id, p_seat: 1, p_token: owner_token });
  assert.deepEqual(res.booking.seats, ['Rolf', null, null, null]);
});

test('alle kan aflyse en booking – også en spillet, hvor resultatet bliver stående', async () => {
  const { book, rpc, db } = await setup();
  const { booking } = await book('14:00', 'Rolf', ['Anne']);
  await rpc('cancel_booking', { p_id: booking.id, p_token: null });
  assert.equal((await db.query('select * from bookings')).rows.length, 0);
  const played = await book('10:00', 'Rolf', ['Anne', 'Bo']);
  await save(rpc, played.booking.id, null);
  await rpc('cancel_booking', { p_id: played.booking.id, p_token: 'gæt' });
  const left = (await db.query('select booking_id from results')).rows;
  assert.deepEqual(left, [{ booking_id: null }]);
  await assert.rejects(rpc('cancel_booking', { p_id: played.booking.id, p_token: null }), /findes ikke/);
});

test('max kommende kampe pr. person', async () => {
  const { book } = await setup();
  await book('15:00', 'Rolf');
  await book('15:20', 'Anne', ['rolf']);
  await assert.rejects(book('15:40', 'ROLF'), /max 2/);
  const free = await setup({ max_active_per_person: 0 });
  await free.book('15:00', 'Rolf');
  await free.book('15:20', 'Rolf');
  assert.ok(await free.book('15:40', 'Rolf'));
});

test('samme spiller kan ikke stå to gange', async () => {
  const { book } = await setup();
  await assert.rejects(book('16:00', 'Rolf', ['Anne', 'rolf']), /to gange/);
});

test('en anonym browser kan læse bookinger, men ikke snyde', async () => {
  const { book, db } = await setup();
  await book('16:20', 'Rolf');
  assert.equal((await db.query('select * from bookings')).rows.length, 1);
  assert.equal((await db.query('select * from settings')).rows.length, 1);
  await assert.rejects(db.query('select * from booking_secrets'), /permission denied/);
  await assert.rejects(
    db.query(`insert into bookings (date, start, seats, created_by) values ('${DAY}', '16:40', '{a,b,c,d}', 'a')`),
    /permission denied/,
  );
  await assert.rejects(db.query(`update bookings set seats = '{x,y,z,w}'`), /permission denied/);
  await assert.rejects(db.query('delete from bookings'), /permission denied/);
  await assert.rejects(db.query('update settings set max_active_per_person = 99'), /permission denied/);
  await assert.rejects(db.query(`select _bt_assert_under_limit('Rolf')`), /permission denied/);
});

// ───── Scoreboard ─────

const debts = (...list) => JSON.stringify(list.map(([debtor, creditor, stake]) => ({ debtor, creditor, stake })));
const save = (rpc, booking_id, token, extra = {}) =>
  rpc('save_result', {
    p_booking_id: booking_id,
    p_token: token,
    p_winner: 'A',
    p_debts: debts(['Bo', 'Rolf', 'monster']),
    ...extra,
  });

test('et resultat kan have forskellige drikke til forskellige vindere', async () => {
  const { book, rpc } = await setup();
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  const r = await save(rpc, booking.id, owner_token, {
    p_score_a: 11,
    p_score_b: 7,
    p_debts: debts(['bo', 'Rolf', 'monster'], ['Cecilie', 'anne', 'arla']),
  });
  assert.deepEqual(r.team_a, ['Rolf', 'Anne']);
  assert.deepEqual(r.team_b, ['Bo', 'Cecilie']);
  assert.deepEqual(
    r.debts.map((d) => [d.debtor, d.creditor, d.stake, d.paid]),
    [
      ['Bo', 'Rolf', 'monster', false],
      ['Cecilie', 'Anne', 'arla', false],
    ],
    'navne rettes til holdets stavemåde',
  );
});

test('gæld skal gå fra taberholdet til vinderholdet', async () => {
  const { book, rpc } = await setup();
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_debts: debts(['Anne', 'Rolf', 'arla']) }), /ikke på taberholdet/);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_debts: debts(['Bo', 'Cecilie', 'arla']) }), /ikke på vinderholdet/);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_debts: debts(['Bo', 'Rolf', 'øl']) }), /hvid Monster/);
  const nine = Array.from({ length: 9 }, () => ['Bo', 'Rolf', 'arla']);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_debts: debts(...nine) }), /Højst 8/);
});

test('en kamp kan spilles uden at spille om en drik', async () => {
  const { book, rpc } = await setup();
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  const r = await save(rpc, booking.id, owner_token, { p_debts: '[]', p_score_a: 11, p_score_b: 9 });
  assert.deepEqual(r.debts, []);
  assert.equal(r.winner, 'A');
});

test('alle kan indtaste og rette et resultat – også uden nøgle', async () => {
  const { book, rpc } = await setup();
  const { booking, seat_tokens } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  assert.ok(await save(rpc, booking.id, seat_tokens[1])); // Anne (vinder)
  // Bo (taber) kan også rette efter kampen
  const fixed = await save(rpc, booking.id, seat_tokens[2], { p_winner: 'B', p_debts: debts(['Rolf', 'Bo', 'arla']) });
  assert.equal(fixed.winner, 'B');
  // En kollega uden nøgle (eller med en forkert) må også rette
  assert.equal((await save(rpc, booking.id, null, { p_winner: 'A', p_debts: debts(['Bo', 'Rolf', 'arla']) })).winner, 'A');
  assert.equal((await save(rpc, booking.id, 'gæt', { p_score_a: 11, p_score_b: 2 })).score_a, 11);
});

test('en vinder kan rette resultatet til det andet hold, hvis det blev tastet forkert', async () => {
  const { book, rpc } = await setup();
  const { booking, seat_tokens } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  await save(rpc, booking.id, seat_tokens[1]); // Anne taster "A vandt"
  const fixed = await save(rpc, booking.id, seat_tokens[1], {
    p_winner: 'B',
    p_debts: debts(['Anne', 'Cecilie', 'arla']),
  });
  assert.equal(fixed.winner, 'B');
});

test('resultat kan først indtastes, når kampen er gået i gang', async () => {
  const { book, rpc } = await setup();
  const later = await book('11:00', 'Rolf', ['Anne', 'Bo']);
  await assert.rejects(save(rpc, later.booking.id, later.owner_token), /ikke gået i gang/);
});

test('scoren og holdene valideres', async () => {
  const { book, rpc } = await setup();
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Anne', 'Bo']);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_score_a: 5, p_score_b: 11 }), /passer ikke/);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_score_a: 11 }), /begge scorer/);
  await assert.rejects(save(rpc, booking.id, owner_token, { p_winner: 'C' }), /hvem der vandt/);
  const solo = await setup();
  const s = await solo.book('10:00', 'Rolf', ['Anne']);
  await assert.rejects(save(solo.rpc, s.booking.id, s.owner_token, { p_debts: debts(['Anne', 'Rolf', 'arla']) }), /Begge hold/);
});

test('hver drik har sit eget betalt-kryds, som alle kan sætte', async () => {
  const { book, rpc } = await setup();
  const { booking, owner_token, seat_tokens } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  const r = await save(rpc, booking.id, owner_token, { p_debts: debts(['Bo', 'Rolf', 'monster'], ['Cecilie', 'Anne', 'arla']) });
  const [d1, d2] = r.debts;
  // Alle må krydse af – også uden nøgle
  assert.equal((await rpc('set_debt_paid', { p_debt_id: d1.id, p_token: null, p_paid: true })).debts[0].paid, true);
  assert.ok(await rpc('set_debt_paid', { p_debt_id: d1.id, p_token: seat_tokens[2], p_paid: false }));
  const after = await rpc('set_debt_paid', { p_debt_id: d2.id, p_token: seat_tokens[1], p_paid: true }); // Anne
  assert.deepEqual(after.debts.map((d) => d.paid), [false, true]);
  // Rettes resultatet uden at ændre den drik, bevares "betalt"
  const edited = await save(rpc, booking.id, owner_token, {
    p_score_a: 11,
    p_score_b: 3,
    p_debts: debts(['Bo', 'Rolf', 'arla'], ['Cecilie', 'Anne', 'arla']),
  });
  assert.deepEqual(edited.debts.map((d) => [d.stake, d.paid]), [['arla', false], ['arla', true]]);
});

test('resultatet overlever, at bookingen aflyses, og kan stadig rettes og krydses af', async () => {
  const { book, rpc, db } = await setup();
  const { booking, owner_token, seat_tokens } = await book('10:00', 'Rolf', ['Anne', 'Bo']);
  const r = await save(rpc, booking.id, owner_token);
  await rpc('cancel_booking', { p_id: booking.id, p_token: owner_token });
  assert.equal((await db.query('select booking_id from results')).rows[0].booking_id, null);
  const paid = await rpc('set_debt_paid', { p_debt_id: r.debts[0].id, p_token: seat_tokens[1], p_paid: true });
  assert.equal(paid.debts[0].paid, true);
  // Resultatet kan stadig rettes, selvom bookingen er væk
  const fixed = await rpc('save_result', {
    p_booking_id: null, p_token: null, p_result_id: r.id, p_winner: 'B',
    p_debts: debts(['Rolf', 'Bo', 'monster']), p_score_a: 7, p_score_b: 11,
    p_team_a: ['Rolf', 'Anne'], p_team_b: ['Bo', 'Dorte'],
  });
  assert.deepEqual([fixed.winner, fixed.team_b, fixed.debts.length], ['B', ['Bo', 'Dorte'], 1]);
  await assert.rejects(
    rpc('save_result', { p_booking_id: null, p_token: null, p_result_id: r.id, p_winner: 'A', p_debts: '[]', p_team_a: ['Rolf', 'Ukendt'], p_team_b: ['Bo'] }),
    /ikke på spillerlisten/,
  );
  await rpc('delete_result', { p_result_id: r.id, p_token: null });
  assert.equal((await db.query('select * from result_debts')).rows.length, 0);
});

test('"det er mig": en browser kan hente nøglen til sin plads én gang', async () => {
  const { book, rpc } = await setup();
  const { booking, seat_tokens } = await book('10:00', 'Rolf', ['Henrik', 'Bo']);
  const claimed = await rpc('claim_my_seats', { p_name: 'henrik' });
  assert.deepEqual(claimed, [{ booking_id: booking.id, seat: 1, token: seat_tokens[1] }]);
  assert.deepEqual(await rpc('claim_my_seats', { p_name: 'Henrik' }), [], 'kun første browser får nøglen');
  assert.deepEqual(await rpc('claim_my_seats', { p_name: 'Rolf' }), [], 'bookerens plads er allerede taget');
  // Med nøglen kan Henrik (vinder) indtaste resultatet
  assert.ok(await save(rpc, booking.id, claimed[0].token, { p_debts: debts(['Bo', 'Henrik', 'arla']) }));
});

test('selvtilmeldte har allerede nøglen og kan ikke "claimes" af andre', async () => {
  const { book, rpc } = await setup();
  const { booking } = await book('10:00', 'Rolf', [null, 'Bo']);
  await rpc('join_seat', { p_id: booking.id, p_seat: 1, p_name: 'Dorte' });
  assert.deepEqual(await rpc('claim_my_seats', { p_name: 'Dorte' }), []);
});

test('en anonym browser kan læse resultater, men ikke snyde i dem', async () => {
  const { book, rpc, db } = await setup();
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Anne', 'Bo']);
  await save(rpc, booking.id, owner_token);
  assert.equal((await db.query('select * from results')).rows.length, 1);
  assert.equal((await db.query('select * from result_debts')).rows.length, 1);
  await assert.rejects(db.query('select * from result_secrets'), /permission denied/);
  await assert.rejects(db.query('select * from booking_secrets'), /permission denied/);
  await assert.rejects(db.query(`update result_debts set paid = true`), /permission denied/);
  await assert.rejects(db.query(`delete from results`), /permission denied/);
  await assert.rejects(db.query(`select _bt_match_tokens(id) from bookings`), /permission denied/);
});

// ───── Køleskabet er fjernet ─────

test('køleskabet er væk, og "betalt" kan stadig krydses af og fortrydes', async () => {
  const { book, rpc, db } = await setup();
  await assert.rejects(db.query('select * from fridge'), /does not exist/);
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  const r = await save(rpc, booking.id, owner_token, { p_debts: debts(['Bo', 'Rolf', 'monster'], ['Cecilie', 'Anne', 'arla']) });
  const paid = await rpc('set_debt_paid', { p_debt_id: r.debts[0].id, p_token: owner_token, p_paid: true });
  assert.deepEqual(paid.debts.map((d) => d.paid), [true, false]);
  const undone = await rpc('set_debt_paid', { p_debt_id: r.debts[0].id, p_token: owner_token, p_paid: false });
  assert.deepEqual(undone.debts.map((d) => d.paid), [false, false]);
});

// ───── Spillerlisten ─────

test('kun navne fra spillerlisten kan bookes og tilmeldes – med listens stavemåde', async () => {
  const { book, rpc } = await setup();
  await assert.rejects(book('10:20', 'Ukendt Person'), /ikke på spillerlisten/);
  await assert.rejects(book('10:20', 'Rolf', ['Charmedirektøren']), /ikke på spillerlisten/);
  const { booking } = await book('10:20', 'rolf', ['ANNE']);
  assert.deepEqual(booking.seats, ['Rolf', 'Anne', null, null]);
  await assert.rejects(rpc('join_seat', { p_id: booking.id, p_seat: 2, p_name: 'Møller' }), /ikke på spillerlisten/);
  const joined = await rpc('join_seat', { p_id: booking.id, p_seat: 2, p_name: 'bo' });
  assert.equal(joined.booking.seats[2], 'Bo');
});

test('alle kan oprette en ny spiller, men ikke det samme navn to gange', async () => {
  const { rpc, book } = await setup();
  assert.equal((await rpc('add_player', { p_name: '  Simone  ' })).name, 'Simone');
  await assert.rejects(rpc('add_player', { p_name: 'simone' }), /allerede på listen/);
  await assert.rejects(rpc('add_player', { p_name: 'S' }), /mindst 2 tegn/);
  assert.ok(await book('10:20', 'Simone'));
});

test('holdene kan rettes i resultatet, og bookingen følger med', async () => {
  const { book, rpc, db } = await setup();
  const { booking, owner_token, seat_tokens } = await book('10:00', 'Rolf', ['Anne', 'Bo', 'Cecilie']);
  const r = await save(rpc, booking.id, seat_tokens[2], {
    p_team_a: ['Rolf', 'Dorte'],
    p_team_b: ['Bo', 'Cecilie'],
    p_debts: debts(['Bo', 'Dorte', 'monster']),
  });
  assert.deepEqual(r.team_a, ['Rolf', 'Dorte']);
  const seats = (await db.query('select seats from bookings')).rows[0].seats;
  assert.deepEqual(seats, ['Rolf', 'Dorte', 'Bo', 'Cecilie']);
  // Alle kan stadig rette, også med Annes gamle nøgle
  assert.ok(await save(rpc, booking.id, seat_tokens[1], { p_team_a: ['Rolf', 'Dorte'], p_team_b: ['Bo', 'Cecilie'], p_debts: '[]' }));
  assert.ok(await save(rpc, booking.id, owner_token, { p_team_a: ['Rolf', 'Dorte'], p_team_b: ['Bo', 'Cecilie'], p_debts: '[]' }));
  // Dorte kan hente nøglen til sin nye plads
  const claimed = await rpc('claim_my_seats', { p_name: 'Dorte' });
  assert.equal(claimed.length, 1);
  await assert.rejects(
    save(rpc, booking.id, owner_token, { p_team_a: ['Rolf', 'Rolf'], p_team_b: ['Bo'], p_debts: '[]' }),
    /to gange/,
  );
  await assert.rejects(
    save(rpc, booking.id, owner_token, { p_team_a: ['Rolf', 'Nogen Andre'], p_team_b: ['Bo'], p_debts: '[]' }),
    /ikke på spillerlisten/,
  );
});

test('oprydning: et alias kan flettes ind i den rigtige spiller i hele historikken', async () => {
  const { book, rpc, db } = await setup();
  await db.exec('reset role');
  await db.query(`insert into players (name) values ('Møller'), ('Charme Direktøren'), ('Simone')`);
  await db.exec('set role anon');
  const { booking, owner_token } = await book('10:00', 'Møller', ['Anne', 'Charme Direktøren', 'Bo']);
  await save(rpc, booking.id, owner_token, { p_debts: debts(['Charme Direktøren', 'Møller', 'arla']) });
  await db.exec('reset role');
  await db.query(`select _bt_rename_player('Møller', 'Simone')`);
  await db.query(`select _bt_rename_player('charme direktøren', 'Simone')`);
  const b = (await db.query('select seats, created_by from bookings')).rows[0];
  assert.deepEqual(b.seats, ['Simone', 'Anne', 'Simone', 'Bo']);
  assert.equal(b.created_by, 'Simone');
  const d = (await db.query('select debtor, creditor from result_debts')).rows[0];
  assert.deepEqual([d.debtor, d.creditor], ['Simone', 'Simone']);
  const names = (await db.query(`select name from players where name in ('Møller', 'Charme Direktøren', 'Simone')`)).rows;
  assert.deepEqual(names.map((n) => n.name), ['Simone']);
  await db.exec('set role anon');
  await assert.rejects(db.query(`select _bt_rename_player('Bo', 'Rolf')`), /permission denied/);
  await assert.rejects(db.query(`insert into players (name) values ('Hacker')`), /permission denied/);
});

// ───── Slet dit navn ─────

test('kun browseren der oprettede navnet kan slette det – og alle kampe forsvinder', async () => {
  const { rpc, book, db } = await setup();
  const simone = await rpc('add_player', { p_name: 'Simone' });
  assert.ok(simone.token);
  const { booking, owner_token } = await book('10:00', 'Rolf', ['Simone', 'Bo', 'Cecilie']);
  await save(rpc, booking.id, owner_token, { p_debts: debts(['Bo', 'Simone', 'arla'], ['Cecilie', 'Rolf', 'monster']) });
  const other = await book('10:00', 'Anne', ['Bo'], '2026-10-12');
  await save(rpc, other.booking.id, other.owner_token, { p_debts: '[]' }).catch(() => {}); // fremtidig: ikke startet
  const later = await book('11:00', 'Simone', ['Anne']);

  await assert.rejects(rpc('delete_player', { p_name: 'Simone', p_token: 'gæt', p_confirm: true }), /Kun den browser/);
  const preview = await rpc('delete_player', { p_name: 'simone', p_token: simone.token });
  assert.deepEqual([preview.results, preview.debts, preview.bookings], [1, 2, 2]);
  assert.equal((await db.query('select count(*)::int as n from results')).rows[0].n, 1, 'forhåndsvisning sletter intet');

  const done = await rpc('delete_player', { p_name: 'Simone', p_token: simone.token, p_confirm: true });
  assert.equal(done.deleted, true);
  assert.equal((await db.query('select count(*)::int as n from results')).rows[0].n, 0);
  assert.equal((await db.query('select count(*)::int as n from result_debts')).rows[0].n, 0);
  const seats = (await db.query('select seats, created_by from bookings where id = $1', [booking.id])).rows[0];
  assert.deepEqual(seats.seats, ['Rolf', null, 'Bo', 'Cecilie']);
  const l = (await db.query('select seats, created_by from bookings where id = $1', [later.booking.id])).rows[0];
  assert.deepEqual([l.seats, l.created_by], [[null, 'Anne', null, null], 'Anne']);
  assert.equal((await db.query(`select count(*)::int as n from players where name = 'Simone'`)).rows[0].n, 0);
  await assert.rejects(book('11:20', 'Simone'), /ikke på spillerlisten/);
});

test('spillere uden nøgle kan få den én gang ("det er mig")', async () => {
  const { rpc, db } = await setup();
  const token = await rpc('claim_player', { p_name: 'rolf' });
  assert.ok(token);
  assert.equal(await rpc('claim_player', { p_name: 'Rolf' }), null, 'kun første browser');
  assert.equal(await rpc('claim_player', { p_name: 'Findes Ikke' }), null);
  const preview = await rpc('delete_player', { p_name: 'Rolf', p_token: token });
  assert.equal(preview.results, 0);
  await assert.rejects(db.query('select * from player_secrets'), /permission denied/);
});
