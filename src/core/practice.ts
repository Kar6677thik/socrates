// Practice sets: saved quiz definitions you can retake as often as you like. A set stores what to ask (mode, tags,
// question ids, limit, time limit, types, difficulty); every start makes a fresh session from it, so a set never
// "expires" the way a one-off session link can.
import { z } from 'zod';
import { type DB, now, tx } from './db.ts';
import type { Tags } from './tags.ts';
import type { Study } from './study.ts';
import { MODES } from './study.ts';
import { QTYPES, type QType } from './qtypes.ts';
import { links } from './links.ts';

export const PracticeSetInput = z
  .object({
    name: z.string().trim().min(1).max(120).describe('Shown on the card, e.g. "Quant Mock 1"'),
    group: z.string().trim().max(80).optional().describe('Section heading the set is listed under, e.g. "Mock Tests"'),
    description: z.string().trim().max(500).optional(),
    mode: z.enum(MODES).optional().describe('practice (default), exam, adaptive, weak or srs'),
    tags: z.array(z.string().min(1)).max(20).optional().describe('Tag paths ("aptitude > quant"); subtags included. Must exist.'),
    question_ids: z.array(z.number().int().positive()).max(500).optional().describe('Fixed questions; combined with tags if both are given'),
    limit: z.number().int().min(1).max(500).optional().describe('Questions per run'),
    time_limit_s: z.number().int().min(30).max(6 * 3600).optional().describe('Countdown for the whole run, from when it is opened'),
    types: z.array(z.enum(QTYPES as [QType, ...QType[]])).optional(),
    difficulty: z.tuple([z.number().int().min(1).max(5), z.number().int().min(1).max(5)]).optional(),
    sort_order: z.number().int().optional().describe('Position within its group (lower first)'),
  })
  .strict();
export type PracticeSetInput = z.infer<typeof PracticeSetInput>;

interface StoredConfig {
  mode: (typeof MODES)[number];
  tag_ids?: number[];
  question_ids?: number[];
  limit?: number;
  time_limit_s?: number;
  types?: QType[];
  difficulty?: [number, number];
}

interface Row { id: number; name: string; group_name: string; description: string | null; config: string; sort_order: number; created_by: string; created_at: number; updated_at: number }

export type CreateResult =
  | { index: number; status: 'created' | 'exists'; id: number }
  | { index: number; status: 'invalid'; errors: string[] };

export class PracticeSets {
  db: DB;
  tags: Tags;
  study: Study;
  constructor(db: DB, tags: Tags, study: Study) {
    this.db = db;
    this.tags = tags;
    this.study = study;
  }

  /** Validate an input into a stored config; tag paths are resolved to ids so renames and merges keep working. */
  private toConfig(input: PracticeSetInput): { ok: true; config: StoredConfig } | { ok: false; errors: string[] } {
    const errors: string[] = [];
    const mode = input.mode ?? 'practice';
    const tagIds: number[] = [];
    for (const p of input.tags ?? []) {
      const r = this.tags.resolve(p);
      if (r.tag_id) tagIds.push(r.tag_id);
      else errors.push(`Unknown tag "${p}"${r.suggestions?.length ? `; did you mean ${r.suggestions.slice(0, 3).map((s: any) => `"${s.path ?? s.name ?? s}"`).join(', ')}?` : ''}`);
    }
    const ids = [...new Set(input.question_ids ?? [])];
    if (ids.length) {
      const found = new Set((this.db.prepare(`SELECT id FROM questions WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number }[]).map((r) => r.id));
      const missing = ids.filter((id) => !found.has(id));
      if (missing.length) errors.push(`Question ids not found: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? '…' : ''}`);
    }
    if (!tagIds.length && !ids.length && (mode === 'practice' || mode === 'exam'))
      errors.push(`A ${mode} set needs tags or question_ids (adaptive, weak and srs sets may cover everything).`);
    if (input.difficulty && input.difficulty[0] > input.difficulty[1]) errors.push('difficulty must be [min, max].');
    if (errors.length) return { ok: false, errors };
    const config: StoredConfig = { mode };
    if (tagIds.length) config.tag_ids = [...new Set(tagIds)];
    if (ids.length) config.question_ids = ids;
    if (input.limit) config.limit = input.limit;
    if (input.time_limit_s) config.time_limit_s = input.time_limit_s;
    if (input.types?.length) config.types = input.types;
    if (input.difficulty) config.difficulty = input.difficulty;
    return { ok: true, config };
  }

  /** Add sets in one go. A set with the same group and name is reported as existing, so retries never duplicate. */
  create(items: unknown[], actor = 'user'): CreateResult[] {
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) throw new Error('Send 1-100 practice sets.');
    return tx(this.db, () =>
      items.map((raw, index): CreateResult => {
        const parsed = PracticeSetInput.safeParse(raw);
        if (!parsed.success) return { index, status: 'invalid', errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'item'}: ${i.message}`) };
        const input = parsed.data;
        const group = input.group ?? '';
        const existing = this.db.prepare('SELECT id FROM practice_sets WHERE group_name = ? AND name = ?').get(group, input.name) as { id: number } | undefined;
        if (existing) return { index, status: 'exists', id: existing.id };
        const v = this.toConfig(input);
        if (!v.ok) return { index, status: 'invalid', errors: v.errors };
        const order = input.sort_order ?? (this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 n FROM practice_sets WHERE group_name = ?').get(group) as { n: number }).n;
        const t = now();
        const info = this.db
          .prepare('INSERT INTO practice_sets(name, group_name, description, config, sort_order, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(input.name, group, input.description ?? null, JSON.stringify(v.config), order, actor, t, t);
        return { index, status: 'created', id: Number(info.lastInsertRowid) };
      }),
    );
  }

  private row(id: number): Row {
    const r = this.db.prepare('SELECT * FROM practice_sets WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new Error(`Practice set ${id} not found.`);
    return r;
  }

  /** The editable form of a set: what create/update take. */
  private toInput(r: Row): PracticeSetInput {
    const c = JSON.parse(r.config) as StoredConfig;
    return {
      name: r.name, group: r.group_name, ...(r.description ? { description: r.description } : {}), mode: c.mode,
      ...(c.tag_ids?.length ? { tags: c.tag_ids.map((id) => this.tagPath(id)).filter((p): p is string => !!p) } : {}),
      ...(c.question_ids?.length ? { question_ids: c.question_ids } : {}),
      ...(c.limit ? { limit: c.limit } : {}), ...(c.time_limit_s ? { time_limit_s: c.time_limit_s } : {}),
      ...(c.types?.length ? { types: c.types } : {}), ...(c.difficulty ? { difficulty: c.difficulty } : {}),
      sort_order: r.sort_order,
    };
  }

  private tagPath(id: number): string | null {
    let t = this.db.prepare('SELECT path, merged_into_id FROM tags WHERE id = ?').get(id) as { path: string; merged_into_id: number | null } | undefined;
    for (let hops = 0; t?.merged_into_id && hops < 10; hops++) t = this.db.prepare('SELECT path, merged_into_id FROM tags WHERE id = ?').get(t.merged_into_id) as typeof t;
    return t?.path ?? null;
  }

  /** Change fields; anything not given is kept. `group` moves the set to another group (end of it unless sort_order is given). */
  update(id: number, patch: Record<string, unknown>) {
    const r = this.row(id);
    const cur = this.toInput(r);
    const merged: Record<string, unknown> = { ...cur };
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (k === 'id') continue;
      if (v === null) delete merged[k];
      else if (v !== undefined) merged[k] = v;
    }
    if (patch && 'group' in patch && patch.group !== cur.group && !('sort_order' in patch)) delete merged.sort_order;
    const parsed = PracticeSetInput.safeParse(merged);
    if (!parsed.success) throw new Error(`Invalid practice set: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const input = parsed.data;
    const v = this.toConfig(input);
    if (!v.ok) throw new Error(`Invalid practice set: ${v.errors.join('; ')}`);
    const group = input.group ?? '';
    const clash = this.db.prepare('SELECT id FROM practice_sets WHERE group_name = ? AND name = ? AND id != ?').get(group, input.name, id);
    if (clash) throw new Error(`A practice set named "${input.name}" already exists in that group.`);
    const order = input.sort_order ?? (this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 n FROM practice_sets WHERE group_name = ?').get(group) as { n: number }).n;
    this.db
      .prepare('UPDATE practice_sets SET name = ?, group_name = ?, description = ?, config = ?, sort_order = ?, updated_at = ? WHERE id = ?')
      .run(input.name, group, input.description ?? null, JSON.stringify(v.config), order, now(), id);
    return this.get(id);
  }

  /** What a set draws from, as stored (tags by id). */
  definition(id: number): StoredConfig & { id: number; name: string } {
    const r = this.row(id);
    return { ...(JSON.parse(r.config) as StoredConfig), id: r.id, name: r.name };
  }

  delete(id: number) {
    this.row(id);
    tx(this.db, () => {
      this.db.prepare('UPDATE sessions SET practice_set_id = NULL WHERE practice_set_id = ?').run(id);
      this.db.prepare('DELETE FROM practice_sets WHERE id = ?').run(id);
    });
    return { deleted: id };
  }

  /** Put sets in this order (within their groups); ids not listed keep their place after the listed ones. */
  reorder(ids: number[]) {
    if (!Array.isArray(ids) || ids.some((x) => !Number.isInteger(x))) throw new Error('ids must be a list of practice set ids.');
    tx(this.db, () => ids.forEach((id, i) => this.db.prepare('UPDATE practice_sets SET sort_order = ?, updated_at = ? WHERE id = ?').run(i, now(), id)));
    return this.list();
  }

  private describe(r: Row) {
    const c = JSON.parse(r.config) as StoredConfig;
    const input = this.toInput(r);
    const sessionConfig = { ...c, tag_ids: c.tag_ids };
    let pool = 0;
    try {
      pool = this.study.poolSize(sessionConfig);
    } catch {
      pool = 0;
    }
    const size = c.mode === 'exam' ? Math.min(pool, c.limit ?? 30) : c.limit ? Math.min(pool, c.limit) : pool;
    const last = this.db
      .prepare(
        `SELECT s.id, s.started_at, COALESCE(s.opened_at, s.started_at) at, COUNT(a.id) answered, AVG(a.score) score, SUM(a.is_correct) correct
         FROM sessions s JOIN attempts a ON a.session_id = s.id
         WHERE s.practice_set_id = ? GROUP BY s.id ORDER BY s.id DESC LIMIT 1`,
      )
      .get(r.id) as { id: number; at: number; answered: number; score: number | null; correct: number | null } | undefined;
    const runs = (this.db.prepare('SELECT COUNT(*) n FROM sessions s WHERE s.practice_set_id = ? AND EXISTS (SELECT 1 FROM attempts a WHERE a.session_id = s.id)').get(r.id) as { n: number }).n;
    return {
      id: r.id,
      url: links.practiceSet(r.id),
      start_url: links.startPracticeSet(r.id),
      ...input,
      questions: size,
      pool,
      runs,
      last_run: last ? { session_id: last.id, at: last.at, answered: last.answered, correct: last.correct ?? 0, score: last.score == null ? null : +last.score.toFixed(3), url: links.session(last.id) } : null,
      created_by: r.created_by,
      updated_at: r.updated_at,
    };
  }

  get(id: number) {
    return this.describe(this.row(id));
  }

  /** All sets: groups in the order they were first created, then sets by sort_order. */
  list(opts: { group?: string } = {}) {
    const rows = this.db
      .prepare(
        `SELECT p.* FROM practice_sets p
         ${opts.group !== undefined ? 'WHERE p.group_name = ?' : ''}
         ORDER BY (SELECT MIN(id) FROM practice_sets g WHERE g.group_name = p.group_name), p.sort_order, p.id`,
      )
      .all(...(opts.group !== undefined ? [opts.group] : [])) as unknown as Row[];
    return rows.map((r) => this.describe(r));
  }

  /** A fresh session from the definition, every time. */
  start(id: number) {
    const r = this.row(id);
    const c = JSON.parse(r.config) as StoredConfig;
    const s = this.study.startSession({ ...c }, { practiceSetId: id });
    return { ...s, practice_set_id: id, url: links.session(s.session_id) };
  }
}
