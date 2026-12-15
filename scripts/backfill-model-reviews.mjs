#!/usr/bin/env node
// #526 legacy back-fill, dry run only. Prints the review records the
// owner-reviewed answers would create for the registered legacy versions, and
// lists every version still pending. It writes nothing: applying the plan is
// an owner action, run as a reviewed, logged step once the proposed
// model_version_reviews table has a migration slot.
//
//   node scripts/backfill-model-reviews.mjs [answers.json]
import fs from 'node:fs';
import { LEGACY_MODELS } from '../worker/lib/model-registry.js';
import { backfillPlan } from '../worker/lib/model-monitoring.js';

const file = process.argv[2];
const answers = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const versions = LEGACY_MODELS.filter((m) => m.target_state === 'active').map((m) => ({ version_id: `${m.family.family_id}@${m.version}` }));
const plan = backfillPlan(versions, answers);
console.log(JSON.stringify({ dry_run: true, plan }, null, 2));
process.exit(plan.some((p) => p.status === 'invalid') ? 1 : 0);
