import type { QType } from './qtypes.ts';

/**
 * How to write each question type: when it fits, its fields, a valid example and a full-marks answer to it.
 * Agents read this through the `get_question_types` tool; tests check every example against the real validator and
 * grader, and `npm run seed` loads the examples of the newer types.
 */
export interface TypeDoc {
  group: 'Choose' | 'Recall' | 'Maths' | 'Arrange' | 'Code' | 'Listen & speak' | 'Explain';
  use: string;
  fields: string;
  example: { prompt: string } & Record<string, unknown>;
  /** The response that earns full marks (absent = graded by the user or an agent). */
  answer?: unknown;
}

export const TYPE_DOCS: Record<QType, TypeDoc> = {
  mcq_single: {
    group: 'Choose', use: 'Telling close ideas apart. Guessable (1 in n), so prefer a type that makes the user produce the answer when the fact itself matters.',
    fields: 'options (string[] 2-10), correct (0-based index), shuffle? (default true)',
    example: { prompt: 'Which isolation level still allows phantom reads in the SQL standard?', options: ['Repeatable read', 'Serializable'], correct: 0 }, answer: { choice: 0 },
  },
  mcq_multi: {
    group: 'Choose', use: 'Several statements are true at once. Partial credit.',
    fields: 'options (string[] 2-12), correct (index[]), shuffle?',
    example: { prompt: 'Which are ACID properties?', options: ['Atomicity', 'Availability', 'Isolation', 'Partitioning'], correct: [0, 2] }, answer: { choices: [0, 2] },
  },
  true_false: {
    group: 'Choose', use: 'One common misconception, stated plainly. Half of all guesses are right, so use sparingly.',
    fields: 'correct (boolean)', example: { prompt: 'TCP guarantees that data arrives in order.', correct: true }, answer: { value: true },
  },
  fill_blank: {
    group: 'Recall', use: 'Recalling a term, word form or short value inside a sentence.',
    fields: 'prompt contains {{blank}} markers; blanks: [{accept: string[], case_sensitive?, pattern? (regex)}] one per marker, in order',
    example: { prompt: 'She has been working here {{blank}} 2019.', blanks: [{ accept: ['since'] }] }, answer: { blanks: ['since'] },
  },
  cloze: {
    group: 'Recall', use: 'Key terms straight from a note.',
    fields: 'none; the prompt holds the answers: {{c1::answer}}, alternatives with |, hint after :: as in {{c1::H2O|water::formula}}',
    example: { prompt: 'A page fault happens when the page is not in {{c1::main memory|RAM|memory}}.' }, answer: { blanks: ['RAM'] },
  },
  list_recall: {
    group: 'Recall', use: 'Free recall of a whole set: "name the 7 OSI layers", "4 deadlock conditions", "any 3 advantages". Stronger than recognising them in options.',
    fields: 'answers (string[] 2-40, alternatives with | inside an item), required? (name any N of them), in_order? (sequence matters)',
    example: { prompt: 'Name the four conditions for deadlock.', answers: ['Mutual exclusion', 'Hold and wait', 'No preemption|no pre-emption', 'Circular wait'] },
    answer: { entries: ['circular wait', 'no pre-emption', 'hold and wait', 'mutual exclusion'] },
  },
  flashcard: {
    group: 'Recall', use: 'Quick self-rated recall when no automatic check fits.', fields: 'back (answer side)',
    example: { prompt: 'What does WAL stand for?', back: 'Write-ahead log' },
  },
  table: {
    group: 'Recall', use: 'Comparisons, truth tables, tracing variables step by step, scheduling (Gantt) and page-replacement working.',
    fields: 'columns (string[]), rows (string[][], one cell per column); a cell to fill in is {{answer}} or {{answer|alternative}}; case_sensitive?',
    example: { prompt: 'FCFS scheduling: fill in the times.', columns: ['Process', 'Arrival', 'Burst', 'Completion', 'Waiting'], rows: [['P1', '0', '4', '{{4}}', '{{0}}'], ['P2', '1', '3', '{{7}}', '{{3}}']] },
    answer: { blanks: ['4', '0', '7', '3'] },
  },
  image_label: {
    group: 'Recall', use: 'Naming the parts of a diagram (architecture, circuit, anatomy, map).',
    fields: 'image (URL from `upload_image` or https), labels [{x, y, label}] as fractions of the image from the top left, distractors?',
    example: { prompt: 'Label the shapes.', image: 'https://example.com/shapes.png', labels: [{ x: 0.2, y: 0.5, label: 'Square' }, { x: 0.5, y: 0.5, label: 'Circle' }] }, answer: { map: [0, 1] },
  },
  hotspot: {
    group: 'Recall', use: 'Finding one place in an image.',
    fields: 'image (URL from `upload_image` or https), regions [{x, y, w, h, label?}] as fractions, top-left origin; a click inside any is right',
    example: { prompt: 'Click the circle.', image: 'https://example.com/shapes.png', regions: [{ x: 0.4, y: 0.3, w: 0.2, h: 0.4 }] }, answer: { x: 0.5, y: 0.5 },
  },
  numeric: {
    group: 'Maths', use: 'A calculation with fixed numbers. If the method matters more than this one sum, use parametric.',
    fields: 'answer (number), tolerance?, relative? (tolerance as a fraction), unit?',
    example: { prompt: 'What is 15% of 240?', answer: 36 }, answer: { value: '36' },
  },
  parametric: {
    group: 'Maths', use: 'BEST for quant and any formula-based skill: the numbers change on every run, so the user learns the method instead of memorising the answer.',
    fields: 'prompt, explanation and hints use {{name}} and {{= formula}}; variables [{name, and ONE of: min+max(+step) | choices | expr (from earlier variables)}]; constraints? (string[] that must hold); formula (the answer); tolerance? (default: whole answers exact, others to 2 decimals), relative?, unit?. Formulas: + - * / % ^ ( ) comparisons && || ?: and abs min max round(x,d) floor ceil sqrt gcd lcm ncr npr fact mod isint isprime ln log10 exp sin cos tan pi. Tip: pick the answer first and derive the given numbers, so the sums come out clean',
    example: {
      prompt: 'A train {{len}} m long passes a pole in {{t}} s. What is its speed?', unit: 'km/h',
      variables: [{ name: 'ms', min: 10, max: 30, step: 5 }, { name: 't', min: 6, max: 18 }, { name: 'len', expr: 'ms * t' }], formula: 'len / t * 18 / 5',
      explanation: 'Speed = {{len}} / {{t}} = {{ms}} m/s = {{ms}} × 18/5 = {{= ms * 18 / 5}} km/h',
    },
  },
  constraint: {
    group: 'Maths', use: 'Many answers are right: digit puzzles, "give two numbers such that…", "find a counterexample". Any answer that meets the conditions counts.',
    fields: 'fields [{name, label?}], conditions (formulas that must all hold, same language as parametric), min?, max?, integer?, distinct?, example {name: value} (one valid solution, checked)',
    example: { prompt: 'Fill in different digits: a × b + c = 23', fields: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], conditions: ['a * b + c == 23'], min: 1, max: 9, integer: true, distinct: true, example: { a: 4, b: 5, c: 3 } },
    answer: { values: ['3', '6', '5'] },
  },
  drill: {
    group: 'Maths', use: 'Speed and fluency: endless generated items, new every run. One question per skill and level is enough.',
    fields: 'generator (arithmetic | tables | percentages | number_series | switch_challenge | digit_challenge), level? 1-3, count? (3-30, default 10), limit_seconds? (countdown)',
    example: { prompt: 'Mental arithmetic, level 1.', generator: 'arithmetic', level: 1, count: 5, limit_seconds: 60 },
  },
  matching: {
    group: 'Arrange', use: 'Term and meaning pairs, one to one. Partial credit.',
    fields: 'pairs [{left, right}] (2-12), distractors? (extra right items)',
    example: { prompt: 'Match the port to the protocol.', pairs: [{ left: '22', right: 'SSH' }, { left: '53', right: 'DNS' }], distractors: ['SMTP'] }, answer: { map: [0, 1] },
  },
  categorize: {
    group: 'Arrange', use: 'Classifying: which statements are DDL or DML, which sorts are stable, countable or uncountable nouns. Partial credit.',
    fields: 'categories [{name, items: string[]}] (2-6 groups, 3-24 items in total)',
    example: { prompt: 'Sort the SQL commands.', categories: [{ name: 'DDL', items: ['CREATE', 'ALTER'] }, { name: 'DML', items: ['INSERT', 'UPDATE'] }] }, answer: { map: [0, 0, 1, 1] },
  },
  ordering: {
    group: 'Arrange', use: 'Sequences, rankings and jumbled sentences (give the phrases as items). Partial credit by pairwise order.',
    fields: 'items in the CORRECT order (3-12); shown shuffled',
    example: { prompt: 'Build the sentence.', items: ['The report', 'that you asked for', 'is on your desk.'] }, answer: { order: [0, 1, 2] },
  },
  spot_error: {
    group: 'Arrange', use: 'Error spotting in grammar, a proof, or code with a bug. Asking for the fix makes it much stronger. Include some with no error.',
    fields: 'segments (string[], the text in clickable pieces, or whole lines of code), errors [{index, fix?: string[] accepted corrections}] ([] = no error), language? (for code)',
    example: { prompt: 'Find the error and correct it.', segments: ['Neither of the boys', 'have finished', 'their homework.'], errors: [{ index: 1, fix: ['has finished'] }] },
    answer: { picks: [1], fixes: { 1: 'has finished' } },
  },
  output: {
    group: 'Code', use: 'Reading code: what does this print? Also shell and SQL one-liners.',
    fields: 'code, language, expected_output (exact; compared line by line)',
    example: { prompt: 'What does this print?', language: 'cpp', code: 'int x = 5;\ncout << x++ << endl;\ncout << x;', expected_output: '5\n6' }, answer: { text: '5\n6' },
  },
  parsons: {
    group: 'Code', use: 'Building a known algorithm from shuffled lines, a step before writing it from scratch.',
    fields: 'lines (the program in the CORRECT order, with indentation), distractors? (wrong lines), language, indent? (check indentation; default only for python)',
    example: { prompt: 'Binary search.', language: 'python', lines: ['def search(a, x):', '    lo, hi = 0, len(a) - 1', '    while lo <= hi:', '        m = (lo + hi) // 2', '        if a[m] == x: return m', '        if a[m] < x: lo = m + 1', '        else: hi = m - 1', '    return -1'], distractors: ['while lo < hi:'] },
    answer: { order: [0, 1, 2, 3, 4, 5, 6, 7], indents: [0, 1, 1, 2, 2, 2, 2, 1] },
  },
  sql: {
    group: 'Code', use: 'Writing a real query: it is run and its rows are compared with the solution\'s.',
    fields: 'setup_sql (CREATE TABLE + INSERT, SQLite syntax; rows should separate a right query from a nearly right one: ties, NULLs, empty groups), solution_sql (one SELECT), order_matters?',
    example: {
      prompt: 'List each department with its number of employees, including departments with none.',
      setup_sql: "CREATE TABLE dept(id INTEGER PRIMARY KEY, name TEXT);\nCREATE TABLE emp(id INTEGER PRIMARY KEY, name TEXT, dept_id INTEGER);\nINSERT INTO dept VALUES (1,'Sales'),(2,'Legal'),(3,'IT');\nINSERT INTO emp VALUES (1,'Asha',1),(2,'Ravi',1),(3,'Mei',3);",
      solution_sql: 'SELECT d.name, COUNT(e.id) FROM dept d LEFT JOIN emp e ON e.dept_id = d.id GROUP BY d.id',
    },
    answer: { sql: 'select name, (select count(*) from emp where dept_id = dept.id) as n from dept' },
  },
  code: {
    group: 'Code', use: 'Writing a function from scratch.',
    fields: 'language, starter?, then EITHER tests [{args: [...], expected, hidden?}] calling function_name (default "solution") for javascript (run automatically), OR reference_solution for any language (graded by you via `submit_grades`)',
    example: { prompt: 'Return the sum of an array.', language: 'javascript', tests: [{ args: [[1, 2, 3]], expected: 6 }, { args: [[]], expected: 0, hidden: true }] },
    answer: { code: 'const solution = (xs) => xs.reduce((a, b) => a + b, 0)' },
  },
  dictation: {
    group: 'Listen & speak', use: 'Listening accuracy: the browser speaks a sentence and the user types it. Scored by words.',
    fields: 'text (what is spoken; spell out anything a voice could read two ways), lang? (en-IN, en-GB…), rate? (0.5-1.5), plays? (default 3). Do not repeat the text in the prompt',
    example: { prompt: 'Type exactly what you hear.', text: 'The meeting has been moved to Thursday afternoon.' }, answer: { text: 'the meeting has been moved to thursday afternoon' },
  },
  speaking: {
    group: 'Listen & speak', use: 'Speaking tests: reading aloud, repeating a sentence, retelling a story, answering an open question or interview question out loud.',
    fields: 'speak_mode (read_aloud | repeat | retell | respond), text (all but respond), model_answer? and rubric? [{criterion, points}] (respond needs one), prep_seconds?, speak_seconds? (default 45), lang?. read_aloud and repeat are scored by words when the browser transcribes; the rest is graded by the user, or by you from the transcript via `submit_grades`',
    example: { prompt: 'Repeat the sentence.', speak_mode: 'repeat', text: 'Please send me the updated file before noon.', speak_seconds: 10 }, answer: { transcript: 'please send me the updated file before noon', seconds: 4 },
  },
  multi_part: {
    group: 'Explain', use: 'One passage, chart, table or scenario with several questions: data interpretation sets, reading and listening comprehension, memory games, a problem worked in steps.',
    fields: 'stimulus? (markdown), stimulus_mode? (read | listen = spoken, text hidden | flash = shown for stimulus_seconds, then hidden), stimulus_seconds?, plays? (listen, default 2), lang?, parts [{type, prompt, points?, explanation?, ...that type\'s fields}] (1-12). Part types: every type graded on the spot except parametric, drill, sql, dictation and speaking',
    example: {
      prompt: 'Use the table to answer.', stimulus: '| Year | Sales | Costs |\n|---|---|---|\n| 2024 | 200 | 150 |\n| 2025 | 250 | 175 |',
      parts: [{ type: 'numeric', prompt: 'Percentage growth in sales?', answer: 25, unit: '%', points: 2 }, { type: 'mcq_single', prompt: 'Which year had the higher profit?', options: ['2024', '2025'], correct: 1 }],
    },
    answer: { parts: [{ value: '25' }, { choice: 1 }] },
  },
  short_answer: {
    group: 'Explain', use: '"Explain why", definitions in own words, design and interview answers. Always give a rubric.',
    fields: 'model_answer, rubric? [{criterion, points}], long? (essay box). Graded by you via `submit_grades`',
    example: { prompt: 'Why does an index slow down writes?', model_answer: 'Every insert, update and delete must also change the index.', rubric: [{ criterion: 'Index must be maintained on writes', points: 1 }] },
  },
};
