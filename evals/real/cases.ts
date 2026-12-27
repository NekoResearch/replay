import { assert } from "../../src/manifest.ts";
import type { EvalDifficulty } from "../types.ts";

export type RealRepo = "linkding" | "pocketbase";

export interface RealPatch {
  readonly file: string;
  readonly find: string;
  readonly replace: string;
}

export interface RealCase {
  readonly id: string;
  readonly repo: RealRepo;
  readonly category: "real-linkding" | "real-pocketbase";
  readonly difficulty: EvalDifficulty;
  readonly title: string;
  readonly patch: RealPatch;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
}

export const REAL_CASES: readonly RealCase[] = [
  {
    id: "real-linkding-create-bookmark",
    repo: "linkding",
    category: "real-linkding",
    difficulty: "easy",
    title: "Linkding new bookmark view",
    patch: {
      file: "bookmarks/views/bookmarks.py",
      find:
        "    if request.method == \"POST\" and form.is_valid():\n" +
        "        form.save()\n" +
        "        if form.is_auto_close:",
      replace:
        "    if request.method == \"POST\" and form.is_valid():\n" +
        "        if form.is_auto_close:",
    },
  },
  {
    id: "real-linkding-edit-bookmark",
    repo: "linkding",
    category: "real-linkding",
    difficulty: "medium",
    title: "Linkding edit bookmark view",
    patch: {
      file: "bookmarks/views/bookmarks.py",
      find:
        "    if request.method == \"POST\" and form.is_valid():\n" +
        "        form.save()\n" +
        "        return HttpResponseRedirect(return_url)",
      replace:
        "    if request.method == \"POST\" and form.is_valid():\n" +
        "        return HttpResponseRedirect(return_url)",
    },
  },
  {
    id: "real-linkding-remove-bookmark",
    repo: "linkding",
    category: "real-linkding",
    difficulty: "medium",
    title: "Linkding remove bookmark action",
    patch: {
      file: "bookmarks/views/bookmarks.py",
      find:
        "def remove(request: HttpRequest, bookmark_id: int | str):\n" +
        "    bookmark = access.bookmark_write(request, bookmark_id)\n" +
        "    bookmark.delete()",
      replace:
        "def remove(request: HttpRequest, bookmark_id: int | str):\n" +
        "    bookmark = access.bookmark_write(request, bookmark_id)\n" +
        "    pass",
    },
  },
  {
    id: "real-linkding-archive-bookmark",
    repo: "linkding",
    category: "real-linkding",
    difficulty: "hard",
    title: "Linkding archive bookmark action",
    patch: {
      file: "bookmarks/views/bookmarks.py",
      find:
        "def archive(request: HttpRequest, bookmark_id: int | str):\n" +
        "    bookmark = access.bookmark_write(request, bookmark_id)\n" +
        "    archive_bookmark(bookmark)",
      replace:
        "def archive(request: HttpRequest, bookmark_id: int | str):\n" +
        "    bookmark = access.bookmark_write(request, bookmark_id)\n" +
        "    pass",
    },
  },
  {
    id: "real-linkding-search-query",
    repo: "linkding",
    category: "real-linkding",
    difficulty: "hard",
    title: "Linkding search action redirect",
    patch: {
      file: "bookmarks/views/bookmarks.py",
      find: "    query_string = urllib.parse.urlencode(query_params)",
      replace: "    query_string = \"\"",
    },
  },
  {
    id: "real-linkding-update-state",
    repo: "linkding",
    category: "real-linkding",
    difficulty: "super-hard",
    title: "Linkding update bookmark state",
    patch: {
      file: "bookmarks/views/bookmarks.py",
      find:
        "    bookmark.is_archived = request.POST.get(\"is_archived\") == \"on\"\n" +
        "    bookmark.unread = request.POST.get(\"unread\") == \"on\"\n" +
        "    bookmark.shared = request.POST.get(\"shared\") == \"on\"\n" +
        "    bookmark.save()",
      replace: "    bookmark.save()",
    },
  },
  {
    id: "real-pocketbase-health-code",
    repo: "pocketbase",
    category: "real-pocketbase",
    difficulty: "medium",
    title: "PocketBase health response code",
    patch: {
      file: "apis/health.go",
      find: "Code:    http.StatusOK,",
      replace: "Code:    http.StatusInternalServerError,",
    },
  },
  {
    id: "real-pocketbase-collections-auth",
    repo: "pocketbase",
    category: "real-pocketbase",
    difficulty: "hard",
    title: "PocketBase collections API authentication",
    patch: {
      file: "apis/collection.go",
      find: "subGroup := rg.Group(\"/collections\").Bind(RequireSuperuserAuth())",
      replace: "subGroup := rg.Group(\"/collections\")",
    },
  },
];

export function validateRealCases(cases: readonly RealCase[] = REAL_CASES): void {
  assert(cases.length === 8, "real benchmark needs eight cases");
  const ids = new Set<string>();
  for (const item of cases) {
    assert(item.id.length > 0 && item.id.length <= 100, "real case id must be bounded");
    assert(!ids.has(item.id), `duplicate real case id: ${item.id}`);
    ids.add(item.id);
    assert(item.title.length > 0 && item.title.length <= 200, "real case title bounded");
    assert(item.patch.file.length > 0 && !item.patch.file.startsWith("/"), "patch path relative");
    assert(item.patch.find.length > 0 && item.patch.find !== item.patch.replace, "patch differs");
    assert(item.repo === "linkding" || item.repo === "pocketbase", "real repo supported");
  }
  assert(new Set(cases.map((item) => item.repo)).size === 2, "real benchmark covers two repos");
}
