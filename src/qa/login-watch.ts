import { assert } from "../manifest.ts";
import type { BrowserDriver } from "../server/browser.ts";

export type LoginBrowser = Pick<BrowserDriver, "hasPasswordField" | "storageState">;

export interface LoginStep {
  readonly typedSecret: boolean;
  readonly opensPage: boolean;
}

export class LoginWatch {
  private found = false;
  private typed = false;
  private formStorage: string | null = null;

  constructor(private readonly browser: LoginBrowser) {
    assert(typeof browser.hasPasswordField === "function", "a login is watched in a browser");
    assert(typeof browser.storageState === "function", "a login is seen in browser storage");
  }

  get signedIn(): boolean {
    if (this.found) assert(this.formStorage === null, "a finished login has no open form");
    return this.found;
  }

  async beforeStep(): Promise<void> {
    if (this.found || !(await this.browser.hasPasswordField())) return;
    this.formStorage = await this.readStorage();
    assert(this.formStorage !== "", "stored state is JSON or nothing");
  }

  async afterStep(step: LoginStep): Promise<void> {
    if (step.typedSecret) this.typed = true;
    const before = this.formStorage;
    this.formStorage = null;
    if (this.found || !this.typed || before === null) return;
    if (await this.browser.hasPasswordField()) return;
    this.typed = false;
    if (step.opensPage) return;
    const storage = await this.readStorage();
    this.found = storage !== null && storage !== before;
    assert(this.formStorage === null, "each step is judged against its own form");
  }

  private async readStorage(): Promise<string | null> {
    const state = await this.browser.storageState().catch(() => null);
    if (state === null) return null;
    assert(Array.isArray(state.cookies), "stored state lists its cookies");
    return JSON.stringify(state);
  }
}
