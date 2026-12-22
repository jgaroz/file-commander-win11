// A small stand-in for the parts of the GitHub REST API that Commander uses.
// It runs inside the harness, on 127.0.0.1, and never talks to github.com.
import crypto from "node:crypto";
import http from "node:http";

export const TOKEN = "test-token";

const hash = (data) => crypto.createHash("sha1").update(data).digest("hex");

export async function startGithub() {
  const blobs = new Map(); // sha -> Buffer
  const trees = new Map(); // sha -> Map(path -> { sha, mode })
  const commits = new Map(); // sha -> { tree, message, parents }
  const repos = new Map(); // lowercase name -> repository
  let serial = 0;
  /** Paths whose upload fails, to test that sources are kept. */
  const failing = new Set();

  const blob = (data) => {
    const sha = hash(data);
    blobs.set(sha, data);
    return sha;
  };
  const tree = (files) => {
    const sha = hash(JSON.stringify([...files].sort()) + ++serial);
    trees.set(sha, new Map(files));
    return sha;
  };
  const commit = (files, message, parents) => {
    const sha = hash(`${message}${++serial}`);
    commits.set(sha, { tree: tree(files), message, parents });
    return sha;
  };
  const filesAt = (repo) => (repo.head ? trees.get(commits.get(repo.head).tree) : new Map());

  const createRepo = (name, isPrivate, branch = "master") => {
    // "master" on purpose: the application must rename it to "main".
    const repo = { name, private: isPrivate, default_branch: branch, pushed_at: "2026-01-02T03:04:05Z", head: null };
    repos.set(name.toLowerCase(), repo);
    return repo;
  };
  const put = (repo, path, data, message) => {
    const files = new Map(filesAt(repo));
    files.set(path, { sha: blob(data), mode: "100644" });
    repo.head = commit(files, message, repo.head ? [repo.head] : []);
  };

  const seeded = createRepo("notes", true, "main");
  put(seeded, "readme.md", Buffer.from("# Notes\n"), "seed");
  put(seeded, "docs/guide.txt", Buffer.from("a guide\n"), "seed");

  const publicData = ({ name, private: isPrivate, default_branch, pushed_at }) => ({
    name,
    private: isPrivate,
    default_branch,
    pushed_at,
    archived: false,
  });

  function route(method, url, body, headers) {
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    if (headers.authorization !== `Bearer ${TOKEN}`) return [401, { message: "Bad credentials" }];
    if (url.pathname === "/user") return [200, { login: "tester" }];
    if (url.pathname === "/user/repos" && method === "GET") {
      return [200, url.searchParams.get("page") === "1" ? [...repos.values()].map(publicData) : []];
    }
    if (url.pathname === "/user/repos" && method === "POST") {
      if (repos.has(body.name.toLowerCase())) return [422, { message: "name already exists on this account" }];
      return [201, publicData(createRepo(body.name, body.private === true))];
    }

    const [root, owner, name, kind, ...rest] = parts;
    const repo = repos.get(String(name).toLowerCase());
    if (root !== "repos" || owner !== "tester" || !repo) return [404, { message: "Not Found" }];

    if (kind === "contents") {
      const path = rest.join("/");
      const current = filesAt(repo).get(path);
      if (failing.has(path)) return [500, { message: "simulated failure" }];
      if (body.branch && body.branch !== repo.default_branch) return [404, { message: "Branch not found" }];
      if (current && !body.sha) return [422, { message: "sha wasn't supplied" }];
      if (body.sha && body.sha !== current?.sha) return [409, { message: "sha does not match" }];
      if (method === "PUT") {
        const data = Buffer.from(body.content, "base64");
        put(repo, path, data, body.message);
        return [current ? 200 : 201, { content: { sha: hash(data) } }];
      }
      const files = new Map(filesAt(repo));
      files.delete(path);
      repo.head = commit(files, body.message, [repo.head]);
      return [200, {}];
    }
    if (kind === "branches" && rest.at(-1) === "rename") {
      repo.default_branch = body.new_name;
      return [201, {}];
    }

    // Git data API: like GitHub, unavailable while a repository has no commits.
    if (kind !== "git") return [404, { message: "Not Found" }];
    if (!repo.head) return [409, { message: "Git Repository is empty." }];
    const [object, ...ref] = rest;
    if (object === "trees" && method === "GET") {
      const items = [];
      const dirs = new Set();
      for (const [path, file] of filesAt(repo)) {
        const segments = path.split("/");
        for (let i = 1; i < segments.length; i++) dirs.add(segments.slice(0, i).join("/"));
        items.push({ path, type: "blob", mode: file.mode, sha: file.sha, size: blobs.get(file.sha).length });
      }
      return [200, { truncated: false, tree: [...[...dirs].map((path) => ({ path, type: "tree" })), ...items] }];
    }
    if (object === "blobs") return [200, blobs.get(ref[0])];
    if (object === "ref" || (object === "refs" && method === "PATCH")) {
      if (ref.slice(1).join("/") !== repo.default_branch) return [404, { message: "Not Found" }];
      if (method === "GET") return [200, { object: { sha: repo.head } }];
      if (!commits.get(body.sha)?.parents.includes(repo.head)) return [422, { message: "not a fast forward" }];
      repo.head = body.sha;
      return [200, {}];
    }
    if (object === "commits" && method === "GET") return [200, { tree: { sha: commits.get(ref[0]).tree } }];
    if (object === "commits") {
      const sha = hash(`${body.message}${++serial}`);
      commits.set(sha, body);
      return [201, { sha }];
    }
    if (object === "trees") {
      const files = new Map(trees.get(body.base_tree));
      for (const entry of body.tree) {
        if (entry.sha === null) files.delete(entry.path);
        else files.set(entry.path, { sha: entry.sha, mode: entry.mode });
      }
      return [201, { sha: tree(files) }];
    }
    return [404, { message: "Not Found" }];
  }

  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      let status;
      let payload;
      try {
        const text = Buffer.concat(chunks).toString();
        const url = new URL(request.url, "http://127.0.0.1");
        [status, payload] = route(request.method, url, text ? JSON.parse(text) : {}, request.headers);
      } catch (e) {
        [status, payload] = [500, { message: String(e) }];
      }
      response.writeHead(status, { "content-type": "application/json" });
      response.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const find = (name) => repos.get(name.toLowerCase());
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    failing,
    repo: find,
    names: () => [...repos.values()].map((r) => r.name),
    files: (name) => [...filesAt(find(name)).keys()].sort(),
    content: (name, path) => {
      const file = filesAt(find(name)).get(path);
      return file && blobs.get(file.sha);
    },
    /** Commit messages of a repository, newest first. */
    log: (name) => {
      const out = [];
      for (let sha = find(name).head; sha; sha = commits.get(sha).parents[0]) out.push(commits.get(sha).message);
      return out;
    },
    /** A commit made by "someone else". */
    change: (name, path, text) => put(find(name), path, Buffer.from(text), "external change"),
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
