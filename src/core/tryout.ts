import { randomInt } from 'node:crypto';
import type { Questions } from './questions.ts';
import { autoGrade, codeAutoGraded, describeAnswer, publicPrompt, publicSpec, revealAnswer, RESPONSES } from './qtypes.ts';
import { redact, runJs, runSql } from './coderun.ts';

/**
 * Show a question as the user would get it and grade a trial answer, without saving anything or touching the schedule.
 * Used by the editor's "Try it" panel and by agents checking an answer key before (or after) adding a question.
 */
export async function tryQuestion(
  questions: Questions,
  input: { id?: number; item?: Record<string, unknown>; response?: unknown; seed?: number },
  opts: { runCode: boolean },
) {
  let type, prompt: string, spec: any, explanation: string | null;
  if (input.id !== undefined) {
    const q = questions.get(input.id);
    if (!q) throw new Error(`Question ${input.id} not found.`);
    ({ type, prompt, spec, explanation } = q);
  } else {
    if (!input.item) throw new Error('Give id or item.');
    const v = questions.validate({ tags: ['draft'], ...input.item, ...(Array.isArray(input.item.tags) && !input.item.tags.length ? { tags: ['draft'] } : {}) });
    if (!v.ok) return { valid: false as const, errors: v.errors };
    type = v.q.type; prompt = v.q.prompt; spec = v.spec; explanation = v.q.explanation ?? null;
  }
  const seed = input.seed ?? randomInt(1, 2 ** 31);
  const text = (s: number) => (explanation && type === 'parametric' ? publicPrompt(type, explanation, spec, s) : explanation);
  const out: Record<string, unknown> = {
    valid: true, type, seed, shown: { prompt: publicPrompt(type, prompt, spec, seed), spec: publicSpec(type, spec, seed, prompt) },
  };
  if (type === 'parametric')
    out.other_runs = [1, 2, 3].map((k) => ({ prompt: publicPrompt(type, prompt, spec, seed + k), answer: revealAnswer(type, spec, prompt, seed + k).answer }));
  if (type === 'sql') {
    const r = await runSql(spec.setup_sql, null, spec.solution_sql);
    if (r.setup_failed || r.error) return { valid: false as const, errors: [r.error ?? 'The SQL does not run.'] };
    out.solution_rows = r.expected;
  }
  if (input.response === undefined) return { ...out, answer: revealAnswer(type, spec, prompt, seed), explanation: text(seed) };

  const raw = type === 'parametric' || type === 'drill' ? { seed, ...(input.response as object) } : input.response;
  const resp = RESPONSES[type].safeParse(raw);
  if (!resp.success) throw new Error(`Bad response for ${type}: ${resp.error.issues.map((i) => `${i.path.join('.') || 'response'}: ${i.message}`).join('; ')}`);
  let g = autoGrade(type, spec, resp.data, prompt);
  if (type === 'sql') {
    const r = await runSql(spec.setup_sql, (resp.data as any).sql, spec.solution_sql, !!spec.order_matters);
    const score = r.verdict === 'right' ? 1 : r.verdict === 'wrong_order' ? 0.5 : 0;
    g = { score, correct: score === 1, detail: r };
  } else if (type === 'code' && codeAutoGraded(spec) && opts.runCode) {
    const r = await runJs((resp.data as any).code, spec.tests, spec.function_name ?? 'solution');
    g = { score: r.total ? r.passed / r.total : 0, correct: r.total > 0 && r.passed === r.total, detail: redact(r) };
  }
  const used = Number((resp.data as any).seed ?? seed);
  return {
    ...out,
    result: g ? { grade_status: 'auto', ...g } : { grade_status: 'pending', score: null, correct: null, note: type === 'code' ? 'Not run here; try it in the editor.' : 'Graded by the user or an agent.' },
    in_words: describeAnswer(type, spec, resp.data, prompt),
    answer: revealAnswer(type, spec, prompt, used), explanation: text(used),
  };
}
