import { assert } from "../manifest.ts";
import type { DataValue } from "./invariants/expression.ts";

export interface BrowserSnapshotElement {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  readonly detail: string;
}

export interface BrowserViewport {
  readonly width: number;
  readonly height: number;
}

export interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly elements: readonly BrowserSnapshotElement[];
  readonly text: string;
  readonly viewport?: BrowserViewport;
  readonly layout?: readonly string[];
  readonly symbols?: Readonly<Record<string, DataValue>>;
}

export function assertBrowserSnapshot(value: BrowserSnapshot): void {
  assert(value.url.length > 0, "browser snapshot needs a URL");
  assert(value.elements.length <= 500, "browser snapshot elements must stay bounded");
  assert((value.layout?.length ?? 0) <= 24, "browser snapshot layout must stay bounded");
  assert(Object.keys(value.symbols ?? {}).length <= 500, "snapshot symbols must stay bounded");
}
