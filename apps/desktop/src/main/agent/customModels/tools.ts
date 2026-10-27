/**
 * customModels/tools.ts — the three custom-model agent tools, host-owned.
 *
 * They were `models` pack tools (`tools.json`, kind native); the pack is gone, the
 * tools are not. Descriptions are the pack's verbatim model-facing copy (plan §2:
 * that text is what the model reads, do not rewrite it).
 *
 * Argument names stay kebab-case on purpose: `tools.json` declared them that way,
 * and a rejected parameter must come back naming the field the model actually
 * sent (`base-url`, not `baseUrl`) so the retry can be the right one. Failures are
 * `{ok:false,message}` envelopes, never thrown stacks.
 */
import { z } from 'zod'
import type { Observation, ToolDef } from '../../tools/types'
import { register } from '../../tools/registry'
import {
  LIMIT_RANGES,
  listRows,
  removeCustomModel,
  upsertCustomModel,
} from './store'

const LIST_DESCRIPTION =
  'List every custom model the user has configured (the rows this pack owns in settings.json). Each entry reports id, name, baseUrl, modelId, hasKey (true/false — the API key itself is never returned), contextWindow, maxTokens, createdAt and updatedAt. Use it to answer "which custom models do I have" or to look up the id/name needed by models-add (update path) and models-remove. Reads only; it never writes settings.json, agent/auth.json or agent/models.json. Custom models are stored as custom_* providers shaped {id, name, baseUrl, modelId, headers, apiKey, contextWindow, maxTokens}; baseUrl must be an OpenAI-compatible http(s) endpoint and modelId is that provider\'s own model id.'

const ADD_DESCRIPTION =
  'Add a custom model, or update one in place when id is given. A custom model is a custom_* provider row {id, name, baseUrl, modelId, headers, apiKey, contextWindow, maxTokens}: name is the label shown in the model picker (unique, case-insensitive), baseUrl the OpenAI-compatible endpoint (http:// or https:// only), modelId the provider\'s own model id (e.g. gpt-4o-mini, deepseek-chat), apiKey optional (stored in agent/auth.json, never echoed back), contextWindow/maxTokens optional (the pack\'s documented defaults apply to a new row when omitted). The entry is validated before anything is written: a missing/blank name, a non-http(s) baseUrl, a missing modelId, a bad contextWindow/maxTokens or a non-object entry is rejected and settings.json, agent/auth.json and agent/models.json stay byte-identical. Returns the stored row (same shape as models-list).'

const REMOVE_DESCRIPTION =
  'Remove one custom model by id. The row is deleted from settings.json, its credential from agent/auth.json and its custom_* provider from agent/models.json; if it was the currently selected model the settings pointer is reset too. Requires the exact id from models-list — a name is not enough, because two rows may share a display name across edits. Removing an unknown id is rejected without touching any file. Returns {id} on success.'

const ListArgsSchema = z.object({})

const AddArgsSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).max(120),
  'base-url': z.string().min(1).max(1024),
  'model-id': z.string().min(1).max(200),
  'api-key': z.string().max(8192).optional(),
  'context-window': z
    .number()
    .int()
    .min(LIMIT_RANGES.contextWindow.min)
    .max(LIMIT_RANGES.contextWindow.max)
    .optional(),
  'max-tokens': z
    .number()
    .int()
    .min(LIMIT_RANGES.maxTokens.min)
    .max(LIMIT_RANGES.maxTokens.max)
    .optional(),
})

const RemoveArgsSchema = z.object({ id: z.string().min(1) })

const listTool: ToolDef = {
  name: 'models-list',
  description: LIST_DESCRIPTION,
  schema: ListArgsSchema,
  fn: (): Observation => ({ ok: true, value: listRows() }),
}

const addTool: ToolDef = {
  name: 'models-add',
  description: ADD_DESCRIPTION,
  schema: AddArgsSchema,
  fn: async (args): Promise<Observation> => {
    const a = args as z.infer<typeof AddArgsSchema>
    const res = await upsertCustomModel({
      ...(a.id !== undefined ? { id: a.id } : {}),
      name: a.name,
      baseUrl: a['base-url'],
      modelId: a['model-id'],
      ...(a['api-key'] !== undefined ? { apiKey: a['api-key'] } : {}),
      ...(a['context-window'] !== undefined ? { contextWindow: a['context-window'] } : {}),
      ...(a['max-tokens'] !== undefined ? { maxTokens: a['max-tokens'] } : {}),
    })
    return res.ok ? { ok: true, value: res.value.model } : res
  },
}

const removeTool: ToolDef = {
  name: 'models-remove',
  description: REMOVE_DESCRIPTION,
  schema: RemoveArgsSchema,
  fn: async (args): Promise<Observation> => removeCustomModel(args),
}

export const CUSTOM_MODEL_TOOLS: ToolDef[] = [listTool, addTool, removeTool]

export const CUSTOM_MODEL_TOOL_NAMES = CUSTOM_MODEL_TOOLS.map((t) => t.name)

export function registerCustomModelTools(): void {
  for (const def of CUSTOM_MODEL_TOOLS) register(def)
}
