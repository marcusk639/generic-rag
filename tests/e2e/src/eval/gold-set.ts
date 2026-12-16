/**
 * Gold set — the types, validation and loader for a curated evaluation set.
 *
 * The repository ships NO gold questions, and that is deliberate. A gold set
 * only means something when it describes the knowledge base it is scored
 * against: questions reference documents already indexed in the deployment by
 * their connector `externalId`, and `expectedAnswer` is a domain expert's
 * judgment. Inventing either would manufacture evidence — a gold set whose
 * answers nobody qualified has verified produces confident, meaningless numbers.
 *
 * ── How to supply one ──────────────────────────────────────────────────────
 *
 * Write a JSON array of {@link GoldQuestion} entries outside the repository
 * (it describes real content) and point `GOLD_SET_PATH` at it:
 *
 *   GOLD_SET_PATH=./gold-questions.json pnpm eval:gold
 *
 * `pnpm eval:gold` refuses to run on an empty or invalid set. See
 * docs/evaluation/EVAL-GOLD-SET-GUIDE.md for the authoring process.
 */
import { readFile } from "node:fs/promises";

/** Tier of scoring a question supports. See docs/evaluation/EVAL-GOLD-SET-GUIDE.md. */
export type ScoringTier =
  /** Retrieval + faithfulness only. Automatable, needs no expert review. */
  | "tier1-automatable"
  /**
   * Substantive professional correctness. Requires a credentialed reviewer.
   */
  | "tier2-expert-verified";

export interface GoldQuestion {
  /** Stable id, e.g. "gold-q-001". Never renumber — results are keyed on it. */
  id: string;

  /** The question, phrased the way a staff member would actually type it. */
  query: string;

  /**
   * `externalId`s of indexed documents that SHOULD answer this. Drives
   * recall@k / precision@k / nDCG / MRR. An empty array is meaningful and
   * valuable: it asserts the KB genuinely does not cover this, making the
   * question a coverage test rather than a retrieval test.
   */
  relevant: string[];

  /**
   * What a correct answer must contain — the substance, not exact wording.
   *
   * ⚠ Only a qualified domain expert fills this in. Leave undefined for
   * tier1-automatable questions.
   */
  expectedAnswer?: string;

  tier: ScoringTier;

  /**
   * Who verified `expectedAnswer`, and when (ISO date). Required whenever
   * `expectedAnswer` is set — an unattributed gold answer is not a gold answer.
   */
  verifiedBy?: string;
  verifiedOn?: string;

  /**
   * Why this question is hard. THE most valuable field, and the reason the
   * starter corpus fails: name the near-neighbour that a keyword search would
   * wrongly return. A question with no plausible distractor cannot discriminate
   * between retrieval strategies and adds nothing.
   */
  distractorNote?: string;

  /** Free-text context — where the question came from, caveats. */
  note?: string;
}

/**
 * The built-in gold set: EMPTY by design — see the header. Supply a real one
 * with `GOLD_SET_PATH` (see {@link loadGoldSet}).
 *
 * Target for a supplied set: 30–50 questions, of which a meaningful share carry
 * a `distractorNote`. Thirty easy questions are worth less than ten hard ones.
 */
export const GOLD_QUESTIONS: GoldQuestion[] = [];

/**
 * Load the gold set: the JSON array at `path` (default `GOLD_SET_PATH`), or the
 * built-in empty set when no path is given. A missing file or malformed JSON
 * throws rather than falling back to the empty set, so a typo in the path never
 * reads as "nothing to score".
 */
export async function loadGoldSet(
  path: string | undefined = process.env.GOLD_SET_PATH,
): Promise<GoldQuestion[]> {
  if (!path) return GOLD_QUESTIONS;
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new Error(`gold set at ${path} must be a JSON array`);
  }
  return parsed as GoldQuestion[];
}

/** Validation failure describing one malformed gold-set entry. */
export interface GoldSetIssue {
  id: string;
  problem: string;
}

/**
 * Structural validation. Deliberately strict about provenance: the failure mode
 * this guards against is a gold set that silently degrades into someone's
 * guesses, at which point every number downstream is fiction.
 */
export function validateGoldSet(
  questions: readonly GoldQuestion[] = GOLD_QUESTIONS,
): GoldSetIssue[] {
  const issues: GoldSetIssue[] = [];
  const seen = new Set<string>();

  for (const q of questions) {
    if (seen.has(q.id)) {
      issues.push({ id: q.id, problem: "duplicate id" });
    }
    seen.add(q.id);

    if (!q.query.trim()) {
      issues.push({ id: q.id, problem: "empty query" });
    }

    // An expected answer nobody signed for is worse than none at all: it looks
    // authoritative while being unattributable.
    if (q.expectedAnswer && !(q.verifiedBy && q.verifiedOn)) {
      issues.push({
        id: q.id,
        problem: "expectedAnswer set without verifiedBy + verifiedOn",
      });
    }

    if (q.tier === "tier2-expert-verified" && !q.expectedAnswer) {
      issues.push({
        id: q.id,
        problem: "tier2-expert-verified requires an expectedAnswer",
      });
    }
  }

  return issues;
}

/** True when the gold set has content and no structural problems. */
export function isGoldSetUsable(
  questions: readonly GoldQuestion[] = GOLD_QUESTIONS,
): boolean {
  return questions.length > 0 && validateGoldSet(questions).length === 0;
}
