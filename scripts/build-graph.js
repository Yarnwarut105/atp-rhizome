import { readFile, writeFile } from "node:fs/promises";
import { parseNote } from "../packages/core/parse.js";
import { validateNote, validateUniqueNoteIds } from "../packages/core/validate-note.js";
import { parseRepositoryManifest, isPathWithinNoteDirectories } from "../packages/core/parse-manifest.js";
import { carryOverRepositories, parseGroupRepositories, sameGraphContent } from "./graph-continuity.js";

const API = "https://api.github.com";
const GRAPH_FILE = "apps/viewer/graph-data.json";

function encodePath(path) {
  return path.split("/").map(part => encodeURIComponent(part)).join("/");
}

export function canonicalizeGitHubNoteUrl(value) {
  if (typeof value !== "string") return null;
  let url;
  try { url = new URL(value); } catch { return null; }

  const parts = url.pathname.split("/").filter(Boolean);
  let owner;
  let repository;
  let notePath;

  if (url.hostname === "github.com" && parts.length >= 5 && parts[2] === "blob") {
    owner = parts[0];
    repository = parts[1];
    notePath = parts.slice(4).join("/");
  } else if (url.hostname === "raw.githubusercontent.com" && parts.length >= 4) {
    owner = parts[0];
    repository = parts[1];
    notePath = parts.slice(3).join("/");
  } else {
    return null;
  }

  if (!owner || !repository || !notePath || !/\.(md|markdown)$/i.test(notePath)) {
    return null;
  }

  try { notePath = decodeURIComponent(notePath); } catch { return null; }
  return owner.toLowerCase() + "/" + repository.toLowerCase() + ":" + notePath;
}

export function extractGitHubNoteLinks(markdown) {
  if (typeof markdown !== "string") throw new TypeError("markdown must be a string");
  const links = [];
  const pattern = /\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;

  for (const match of markdown.matchAll(pattern)) {
    const url = match[1].replace(/&amp;/g, "&");
    const targetId = canonicalizeGitHubNoteUrl(url);
    if (targetId) links.push({ url, targetId });
  }
  return links;
}

function selectMetadata(metadata, path) {
  const filename = path.split("/").at(-1).replace(/\.(md|markdown)$/i, "");
  const selected = {};
  for (const key of ["id", "title", "author", "type", "date", "plateau", "pages", "links", "status", "tags"]) {
    const value = metadata[key];
    if (typeof value === "string" || Array.isArray(value)) selected[key] = value;
  }
  if (!selected.title) selected.title = filename;
  return selected;
}

export function buildPublicGraph(records, { onInvalid = () => {} } = {}) {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  if (typeof onInvalid !== "function") throw new TypeError("onInvalid must be a function");

  const candidates = [];
  const pendingLinks = [];

  for (const record of records) {
    if (!record || typeof record.owner !== "string" ||
      typeof record.repository !== "string" || typeof record.branch !== "string" ||
      typeof record.path !== "string" || typeof record.markdown !== "string") {
      throw new TypeError("Invalid note record");
    }

    let parsed;
    try {
      parsed = parseNote(record.markdown);
    } catch (error) {
      onInvalid({ record, errors: [{ field: "frontmatter", message: error.message }] });
      continue;
    }

    if (String(parsed.metadata.status ?? "").toLowerCase() === "draft") continue;

    const validation = validateNote(parsed);
    if (!validation.valid) {
      onInvalid({ record, errors: validation.errors });
      continue;
    }

    const sourceKey = record.owner.toLowerCase() + "/" +
      record.repository.toLowerCase() + ":" + record.path;
    candidates.push({ record, parsed, sourceKey });

    const declared = (parsed.metadata.links ?? []).flatMap(url => {
      const targetId = canonicalizeGitHubNoteUrl(url);
      return targetId ? [{ url, targetId }] : [];
    });
    const bodyLinks = extractGitHubNoteLinks(parsed.body);
    const inBody = new Set(bodyLinks.map(link => link.targetId));
    const extra = new Map(declared
      .filter(link => !inBody.has(link.targetId))
      .map(link => [link.targetId, link]));

    for (const link of [...bodyLinks, ...extra.values()]) {
      pendingLinks.push({
        sourceId: parsed.metadata.id,
        sourceKey,
        targetSourceKey: link.targetId,
        targetUrl: link.url
      });
    }
  }

  const uniqueness = validateUniqueNoteIds(candidates.map(item => item.parsed));
  const duplicateIndexes = new Set(uniqueness.errors.map(error => error.index));
  for (const error of uniqueness.errors) {
    onInvalid({ record: candidates[error.index].record, errors: [error] });
  }

  const validCandidates = candidates.filter((item, index) => !duplicateIndexes.has(index));
  const nodes = validCandidates.map(({ record, parsed, sourceKey }) => {
    const owner = record.owner;
    const repository = record.repository;
    const branch = record.branch;
    const path = record.path;
    const encodedBranch = encodeURIComponent(branch);
    const encodedFilePath = encodePath(path);

    return {
      id: parsed.metadata.id,
      metadata: selectMetadata(parsed.metadata, path),
      sourceKey,
      source: { owner, repository, branch, path },
      repository: owner + "/" + repository,
      noteUrl: "https://github.com/" + owner + "/" + repository +
        "/blob/" + encodedBranch + "/" + encodedFilePath,
      rawUrl: "https://raw.githubusercontent.com/" + owner + "/" + repository +
        "/" + encodedBranch + "/" + encodedFilePath
    };
  });

  const sourceKeyToId = new Map(nodes.map(node => [node.sourceKey, node.id]));
  const knownIds = new Set(nodes.map(node => node.id));
  const validSourceKeys = new Set(validCandidates.map(item => item.sourceKey));

  const edges = pendingLinks
    .filter(link => validSourceKeys.has(link.sourceKey))
    .map(link => {
      const target = sourceKeyToId.get(link.targetSourceKey) ?? null;
      return {
        source: link.sourceId,
        target,
        targetTitle: link.targetSourceKey.split(":").at(-1).split("/").at(-1),
        targetUrl: link.targetUrl,
        resolved: target !== null && knownIds.has(target)
      };
    });

  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    nodes: nodes.map(({ sourceKey, ...node }) => node),
    edges
  };
}

async function requestJson(url, token) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!response.ok) {
    throw new Error("GitHub API request failed (" + response.status + "): " + url);
  }
  return response.json();
}

async function discoverRepositories(token) {
  const repositories = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = new URL(API + "/search/repositories");
    url.searchParams.set("q", "topic:atp-rhizome");
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    url.searchParams.set("sort", "updated");

    const result = await requestJson(url, token);
    const items = Array.isArray(result.items) ? result.items : [];
    repositories.push(...items);
    if (items.length < 100) break;
  }

  return repositories.filter(repo =>
    repo && repo.private === false && repo.archived !== true &&
    repo.owner && typeof repo.owner.login === "string" &&
    typeof repo.default_branch === "string"
  );
}

async function retrieveNotes(repository, token, { listed = false } = {}) {
  const owner = repository.owner.login;
  const name = repository.name;
  const branch = repository.default_branch;
  const manifestUrl = "https://raw.githubusercontent.com/" + owner + "/" + name +
    "/" + encodeURIComponent(branch) + "/.atp-rhizome.yml";
  const manifestResponse = await fetch(manifestUrl);

  // A repository the group listed itself is read even without a manifest (all Markdown),
  // like the viewer does. Repositories found only by topic must have one.
  let notePaths = null;
  if (manifestResponse.status === 404) {
    if (!listed) {
      console.warn("Skipped repository without .atp-rhizome.yml: " + owner + "/" + name);
      return [];
    }
  } else if (!manifestResponse.ok) {
    throw new Error("Unable to retrieve repository manifest: " + owner + "/" + name);
  } else {
    const manifest = parseRepositoryManifest(await manifestResponse.text());
    if (!manifest.valid) {
      console.warn("Skipped repository with invalid manifest " + owner + "/" + name,
        manifest.errors.join("; "));
      return [];
    }
    notePaths = manifest.notePaths;
  }

  const treeUrl = API + "/repos/" + owner + "/" + name +
    "/git/trees/" + encodeURIComponent(branch) + "?recursive=1";
  const tree = await requestJson(treeUrl, token);

  if (tree.truncated) {
    throw new Error("Repository tree is truncated: " + owner + "/" + name);
  }

  const files = (tree.tree ?? []).filter(file =>
    file.type === "blob" && typeof file.path === "string" &&
    (!notePaths || isPathWithinNoteDirectories(file.path, notePaths)) &&
    /\.(md|markdown)$/i.test(file.path)
  );

  const records = [];
  for (let start = 0; start < files.length; start += 8) {
    const batch = files.slice(start, start + 8);
    const contents = await Promise.all(batch.map(async file => {
      const url = "https://raw.githubusercontent.com/" + owner + "/" + name +
        "/" + encodeURIComponent(branch) + "/" + encodePath(file.path);
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error("Unable to retrieve " + owner + "/" + name + "/" + file.path);
      }
      return {
        owner,
        repository: name,
        branch,
        path: file.path,
        markdown: await response.text()
      };
    }));
    records.push(...contents);
  }
  return records;
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required");

  const previous = await readJsonFile(GRAPH_FILE);

  // The group's own list, plus any public repository with the atp-rhizome topic.
  const listedText = await readFile("group-repos.json", "utf8").catch(() => null);
  const group = listedText === null
    ? { repositories: [], warnings: [] }
    : parseGroupRepositories(listedText);
  group.warnings.forEach(message => console.warn(message));

  const targets = new Map(); // lowercase full name -> { fullName, listed, repository? }
  for (const fullName of group.repositories) {
    targets.set(fullName.toLowerCase(), { fullName, listed: true });
  }

  let discovered = true;
  try {
    for (const repository of await discoverRepositories(token)) {
      const key = repository.full_name.toLowerCase();
      targets.set(key, { ...targets.get(key), fullName: repository.full_name, repository });
    }
  } catch (error) {
    discovered = false; // keep what the last good graph held for topic repositories
    console.warn("Could not search by topic; keeping earlier topic repositories.", error.message);
  }

  const records = [];
  const read = new Set();
  const unreadable = new Set();
  for (const [key, target] of targets) {
    try {
      const repository = target.repository ?? await requestJson(API + "/repos/" + target.fullName, token);
      if (repository.private !== false || repository.archived === true) {
        throw new Error("not a public, active repository");
      }
      const notes = await retrieveNotes(repository, token, { listed: target.listed === true });
      records.push(...notes);
      read.add(key);
      process.stdout.write("Read " + notes.length + " Notes from " + target.fullName + "\n");
    } catch (error) {
      unreadable.add(key);
      console.warn("Could not read " + target.fullName + "; keeping its earlier Notes.", error.message);
    }
  }

  // After a failed topic search, repositories not seen this run stay as they were.
  const keep = new Set(unreadable);
  if (!discovered && previous?.nodes) {
    for (const node of previous.nodes) {
      const key = (node.source?.owner + "/" + node.source?.repository).toLowerCase();
      if (!read.has(key)) keep.add(key);
    }
  }

  let graph = buildPublicGraph(records, {
    onInvalid: ({ record, errors }) => {
      console.warn("Skipped invalid Note " + record.owner + "/" + record.repository + "/" + record.path,
        errors.map(error => error.message).join("; "));
    }
  });
  graph = carryOverRepositories(graph, previous, keep, canonicalizeGitHubNoteUrl);

  if (sameGraphContent(graph, previous)) {
    process.stdout.write("Graph unchanged: " + graph.nodes.length + " nodes, " +
      graph.edges.length + " links\n");
    return;
  }

  await writeFile(GRAPH_FILE, JSON.stringify(graph, null, 2) + "\n", "utf8");
  process.stdout.write(
    "Graph generated: " + graph.nodes.length + " nodes, " + graph.edges.length + " links\n"
  );
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
