import { cellEditVersion } from "@pe/host-contracts/agent/draft";
import { detectCitationDiscrepancies } from "@pe/host-contracts/agent/decision";
import {
  createElement,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";
import { Code } from "../src/editor/index.tsx";
import { Grid, gridRefusalOf, fromTsv, toTsv } from "../src/grid/index.tsx";
import {
  scheduleCell,
  useParameterTable,
  targetOutcome,
  restored,
  PutBackList,
} from "../src/grid/parameters.tsx";
import { List, useCollection } from "../src/list/index.tsx";
import { HintHost } from "../src/overlay/index.tsx";
import { Popover } from "../src/overlay/popover.tsx";
import { ArtifactFrame } from "../src/pane/index.tsx";
import { Button, Empty, Input, OutcomeLine, Switcher } from "../src/write/index.tsx";
import "./page.css";

const page = ((globalThis as { pe?: { ui?: object; uiReady?: Promise<object> } }).pe ??= {});
page.ui = {
  createElement,
  h: createElement,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  createRoot,
  Button,
  Input,
  Switcher,
  Code,
  ArtifactFrame,
  HintHost,
  Grid,
  useParameterTable,
  targetOutcome,
  restored,
  PutBackList,
  scheduleCell,
  gridRefusalOf,
  fromTsv,
  toTsv,
  OutcomeLine,
  Empty,
  Popover,
  List,
  useCollection,
  cellEditVersion,
  detectCitationDiscrepancies,
};
page.uiReady ??= Promise.resolve(page.ui);
