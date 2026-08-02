import { Type } from "typebox";

// ── TypeBox schemas matching Zod schemas in ../tools/adapters.ts ──
// ponytail: hand-written mirror of Zod schemas. Keep in sync when adapters change.

const MOUSE_MOVE_TO = Type.Object(
  { x: Type.Number(), y: Type.Number() },
  { additionalProperties: false },
);

const MOUSE_MOVE_R = Type.Object(
  { rx: Type.Number(), ry: Type.Number() },
  { additionalProperties: false },
);

const EMPTY = Type.Object({}, { additionalProperties: false });

const KEY_VK = Type.Object(
  { vk: Type.Number() },
  { additionalProperties: false },
);

const VISION_CAPTURE = Type.Object(
  {
    x1: Type.Number(),
    y1: Type.Number(),
    x2: Type.Number(),
    y2: Type.Number(),
    file: Type.String(),
  },
  { additionalProperties: false },
);

const VISION_GET_COLOR = Type.Object(
  { x: Type.Number(), y: Type.Number() },
  { additionalProperties: false },
);

const VISION_FIND_PIC = Type.Object(
  {
    x1: Type.Number(),
    y1: Type.Number(),
    x2: Type.Number(),
    y2: Type.Number(),
    picName: Type.String(),
    deltaColor: Type.Optional(Type.String()),
    sim: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

const VISION_FIND_COLOR = Type.Object(
  {
    x1: Type.Number(),
    y1: Type.Number(),
    x2: Type.Number(),
    y2: Type.Number(),
    color: Type.String(),
    sim: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

const VISION_CMP_COLOR = Type.Object(
  {
    x: Type.Number(),
    y: Type.Number(),
    color: Type.String(),
    sim: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

const WINDOW_FIND = Type.Object(
  {
    className: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const WINDOW_BIND = Type.Object(
  {
    hwnd: Type.Number(),
    display: Type.Optional(Type.String()),
    mouse: Type.Optional(Type.String()),
    keypad: Type.Optional(Type.String()),
    public: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const WINDOW_IS_BIND = Type.Object(
  { hwnd: Type.Number() },
  { additionalProperties: false },
);

const APP_OPEN_PATH = Type.Object(
  { path: Type.String() },
  { additionalProperties: false },
);

const APP_START = Type.Object(
  {
    target: Type.String(),
    args: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

const WORKFLOW_GET = Type.Object(
  {
    sessionId: Type.Optional(Type.String()),
    workflowId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const WORKFLOW_APPLY = Type.Object(
  {
    sessionId: Type.Optional(Type.String()),
    workflowId: Type.Optional(Type.String()),
    mode: Type.Union([Type.Literal('replace'), Type.Literal('patch')]),
    workflow: Type.Optional(Type.Unknown()),
    ops: Type.Optional(Type.Array(Type.Unknown())),
  },
  { additionalProperties: false },
);

const WORKFLOW_RUN = Type.Object(
  {
    sessionId: Type.Optional(Type.String()),
    workflowId: Type.Optional(Type.String()),
    mode: Type.Optional(Type.Union([Type.Literal('sandbox'), Type.Literal('real')])),
  },
  { additionalProperties: false },
);

export const TOOL_TYPEBOX_BY_REGISTRY: Record<string, unknown> = {
  "mouse.moveTo": MOUSE_MOVE_TO,
  "mouse.moveR": MOUSE_MOVE_R,
  "mouse.leftClick": EMPTY,
  "mouse.rightClick": EMPTY,
  "mouse.middleClick": EMPTY,
  "mouse.leftDown": EMPTY,
  "mouse.leftUp": EMPTY,
  "mouse.rightDown": EMPTY,
  "mouse.rightUp": EMPTY,
  "mouse.wheelUp": EMPTY,
  "mouse.wheelDown": EMPTY,
  "key.press": KEY_VK,
  "key.down": KEY_VK,
  "key.up": KEY_VK,
  "vision.capture": VISION_CAPTURE,
  "vision.getColor": VISION_GET_COLOR,
  "vision.findPic": VISION_FIND_PIC,
  "vision.findColor": VISION_FIND_COLOR,
  "vision.cmpColor": VISION_CMP_COLOR,
  "window.find": WINDOW_FIND,
  "window.bind": WINDOW_BIND,
  "window.unbind": EMPTY,
  "window.isBind": WINDOW_IS_BIND,
  "app.openPath": APP_OPEN_PATH,
  "app.start": APP_START,
  "workflow.get": WORKFLOW_GET,
  "workflow.apply": WORKFLOW_APPLY,
  "workflow.run": WORKFLOW_RUN,
};

export function parametersForRegistry(name: string): unknown {
  const schema = TOOL_TYPEBOX_BY_REGISTRY[name];
  if (!schema) throw new Error(`No TypeBox schema for tool: ${name}`);
  return schema;
}

export function parametersForApiName(apiName: string): unknown {
  // Convert first _ to . (reverse of toApiToolName) then lookup
  const registryName = apiName.includes(".") ? apiName : apiName.replace(/_/, ".");
  return parametersForRegistry(registryName);
}
