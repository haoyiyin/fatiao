#!/usr/bin/env node
/**
 * Dump the System-1 approval condition set as JSON.
 *
 * Single source of truth for anything outside TypeScript that has to ask the same
 * conditions of a model (calibration harnesses, the 2B/Laya accuracy runs). Without
 * this, a Python harness re-types the condition text and drifts from the shipped
 * gate — which is exactly how the first corpus run produced a head that could not
 * be reproduced.
 *
 * Usage:
 *   node --import tsx apps/desktop/scripts/dump-approval-conditions.mjs
 *   node --import tsx apps/desktop/scripts/dump-approval-conditions.mjs \
 *     --tool shell --signals flagged,outside-workspace-write
 *   node --import tsx apps/desktop/scripts/dump-approval-conditions.mjs --all
 *
 * Output: one JSON document on stdout.
 *   { note, criteria, filter, conditions: { <id>: { question, mode, severity,
 *     threshold, denyMessage, uncertainMessage, requiresSignal, tools } },
 *     questions: { <id>: <noul question> } }
 */

import {
  APPROVAL_CONDITIONS,
  APPROVAL_CRITERIA,
  CONDITION_NOTE,
  buildConditionQuestions,
  conditionsForCall,
} from '../src/main/agent/approvalConditions.ts'

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const all = process.argv.includes('--all')
const tool = argValue('--tool') ?? 'shell'
const signals = (argValue('--signals') ?? '')
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0)

const conditions = all
  ? APPROVAL_CONDITIONS
  : conditionsForCall({ tool, signals })

const summary = {}
for (const condition of conditions) {
  summary[condition.id] = {
    label: condition.label,
    question: condition.question,
    mode: condition.mode,
    severity: condition.severity,
    threshold: condition.threshold,
    denyMessage: condition.denyMessage,
    uncertainMessage: condition.uncertainMessage,
    requiresSignal: condition.requiresSignal ?? null,
    tools: condition.tools ?? null,
  }
}

process.stdout.write(
  `${JSON.stringify(
    {
      note: CONDITION_NOTE,
      criteria: APPROVAL_CRITERIA,
      filter: all ? { all: true } : { tool, signals },
      conditions: summary,
      questions: buildConditionQuestions(conditions),
    },
    null,
    2,
  )}\n`,
)
