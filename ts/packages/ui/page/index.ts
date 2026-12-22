import { createElement, Fragment, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Code } from "../src/editor/index.tsx";
import { HintHost } from "../src/overlay/index.tsx";
import { ArtifactFrame } from "../src/pane/index.tsx";
import { Button, Input, Switcher } from "../src/write/index.tsx";
import "./page.css";

const ui = { createElement, h: createElement, Fragment, useEffect, useState, createRoot };
const page = ((globalThis as { pe?: { ui?: object; uiReady?: Promise<object> } }).pe ??= {});
page.ui = { ...ui, Button, Input, Switcher, Code, ArtifactFrame, HintHost };
page.uiReady ??= Promise.resolve(page.ui);
