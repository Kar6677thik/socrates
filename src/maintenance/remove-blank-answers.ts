// Remove the blank answers that out-of-time timed sessions auto-submitted (score 0, no answering time), as if they
// had never been given. Before the clock fix, a timed session made in advance opened already out of time.
//
//   node --no-warnings src/maintenance/remove-blank-answers.ts --sessions 19-38            # dry run: lists them
//   node --no-warnings src/maintenance/remove-blank-answers.ts --sessions 19-38 --apply    # backup, then remove
//
// Only auto-graded answers with time_ms = 0 and score 0 in the given sessions are touched; a real answer always
// takes some time. A backup copy is written to data/backups first. Safe to run while the server is up (one
// SQLite transaction); the server's next reads see the result.
import { App } from '../core/app.ts';
import { backup } from '../core/db.ts';

const args = process.argv.slice(2);
const range = args[args.indexOf('--sessions') + 1];
const apply = args.includes('--apply');
const m = /^(\d+)(?:-(\d+))?$/.exec(args.includes('--sessions') ? range ?? '' : '');
if (!m) {
  console.error('Usage: remove-blank-answers.ts --sessions <from>-<to> [--apply]');
  process.exit(2);
}
const from = Number(m[1]), to = Number(m[2] ?? m[1]);

const app = new App();
const rows = app.db
  .prepare(
    `SELECT a.id, a.session_id, a.question_id FROM attempts a
     WHERE a.session_id BETWEEN ? AND ? AND a.time_ms = 0 AND a.score = 0 AND a.grade_status = 'auto'
     ORDER BY a.session_id, a.id`,
  )
  .all(from, to) as { id: number; session_id: number; question_id: number }[];
const bySession = new Map<number, number>();
for (const r of rows) bySession.set(r.session_id, (bySession.get(r.session_id) ?? 0) + 1);
const kept = app.db
  .prepare('SELECT COUNT(*) n FROM attempts WHERE session_id BETWEEN ? AND ? AND NOT (time_ms = 0 AND score = 0 AND grade_status = \'auto\')')
  .get(from, to) as { n: number };
console.log(`Sessions ${from}-${to}: ${rows.length} blank auto-submitted answers on ${new Set(rows.map((r) => r.question_id)).size} questions; ${kept.n} real answers kept.`);
for (const [s, n] of bySession) console.log(`  session ${s}: ${n}`);
if (!apply) {
  console.log('Dry run. Add --apply to remove them.');
  process.exit(0);
}
if (!rows.length) process.exit(0);
const file = backup(app.db, app.dbPath, 'pre-remove-blank-answers');
console.log(`Backup: ${file}`);
const r = app.study.removeAttempts(rows.map((x) => x.id));
console.log(`Removed ${r.removed} answers; rebuilt ${r.cards_rebuilt} review cards; replayed calibration over ${r.replayed} answers.`);
app.db.close();
