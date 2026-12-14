import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function* readPackets(socket) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of socket) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      const separator = buffer.indexOf(58);
      if (separator === -1) {
        break;
      }
      const length = Number(buffer.subarray(0, separator).toString());
      const end = separator + 1 + length;
      if (buffer.length < end) {
        break;
      }
      yield JSON.parse(buffer.subarray(separator + 1, end).toString());
      buffer = buffer.subarray(end);
    }
  }
}

async function connect(port) {
  const socket = createConnection({ host: "127.0.0.1", port });
  await once(socket, "connect");
  socket.setTimeout(15_000, () => socket.destroy(
    new Error("Firefox stopped responding to the prototype. Restart the launcher and try again.")
  ));
  const packets = readPackets(socket);
  await packets.next();
  socket.setTimeout(0);
  let sequence = 0;
  return {
    async command(name, args = {}) {
      if (socket.destroyed) {
        throw new Error("The Firefox connection closed. Restart the prototype launcher.");
      }
      const id = ++sequence;
      const packet = JSON.stringify([0, id, name, args]);
      socket.setTimeout(15_000);
      socket.write(Buffer.byteLength(packet) + ":" + packet);
      const { value: response } = await packets.next().finally(() => socket.setTimeout(0));
      if (!response || response[0] !== 1 || response[1] !== id) {
        throw new Error("Firefox closed the automation connection.");
      }
      if (response[2]) {
        throw new Error(response[2].message || response[2].error);
      }
      return response[3];
    },
    close() { socket.destroy(); },
  };
}

async function availablePort() {
  const socketServer = createSocketServer();
  socketServer.listen(0, "127.0.0.1");
  await once(socketServer, "listening");
  const { port } = socketServer.address();
  socketServer.close();
  await once(socketServer, "close");
  return port;
}

function scriptFromPage(html, id) {
  const source = html.split('<script id="' + id + '"')[1];
  return source.slice(source.indexOf(">") + 1, source.indexOf("</script>"));
}

function reply(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

export async function launchPrototype({ headless = false, attachPort } = {}) {
  const attached = attachPort !== undefined;
  const firefox = process.env.SAVE_BACK_FIREFOX ||
    "/Applications/Firefox Nightly.app/Contents/MacOS/firefox";
  if (attached) {
    if (!Number.isInteger(attachPort) || attachPort < 1 || attachPort > 65535 || headless) {
      throw new Error("Use --attach-port with a valid local Marionette port and without --headless.");
    }
  } else {
    try {
      await access(firefox);
    } catch {
      throw new Error("Set SAVE_BACK_FIREFOX to the path to your Firefox executable.");
    }
  }

  const html = await readFile(new URL("./prototype-satchel.html", import.meta.url), "utf8");
  const inspector = await readFile(new URL("./inspector.html", import.meta.url), "utf8");
  const engine = scriptFromPage(html, "storage-engine");
  const inputReader = scriptFromPage(html, "input-reader");
  const formReader = scriptFromPage(inspector, "form-reader");
  const route = "/" + randomUUID();
  const server = createServer();
  let profile;
  let browser;
  let session;
  let closed = false;
  let queue = Promise.resolve();
  function schedule(work) {
    const pending = queue.then(work);
    queue = pending.catch(() => {});
    return pending;
  }

  async function close() {
    if (closed) {
      return;
    }
    closed = true;
    session?.close();
    server.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      browser.kill();
      await once(browser, "exit");
    }
    if (profile) {
      await rm(profile, { recursive: true, force: true });
    }
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const host = "127.0.0.1:" + server.address().port;
    const origin = "http://" + host;
    const inspectorURL = origin + route + "/inspector.html";
    const home = attached ? inspectorURL : origin + route + "/prototype-satchel.html";
    if (attached) {
      try {
        session = await connect(attachPort);
      } catch (error) {
        if (error.code === "ECONNREFUSED") {
          throw new Error("Could not connect to your existing Firefox session on port " + attachPort +
            ". Enable local Marionette in that Firefox session and run the same command again.");
        }
        throw error;
      }
    } else {
      profile = await mkdtemp(join(tmpdir(), "firefox-saveback-"));
      const port = await availablePort();
      await writeFile(join(profile, "user.js"), `user_pref("marionette.port", ${port});
user_pref("browser.formfill.enable", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");`);
      const args = ["-no-remote", "-profile", profile, "--marionette"];
      if (headless) {
        args.push("--headless");
      }
      args.push("about:blank");
      browser = spawn(firefox, args, {
        env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let startupLog = "";
      browser.stderr.setEncoding("utf8");
      browser.stderr.on("data", chunk => { startupLog = (startupLog + chunk).slice(-1500); });
      let startError;
      browser.on("error", error => { startError = error; });
      for (let attempt = 0; attempt < 120 && !session; attempt++) {
        if (startError || browser.exitCode !== null || browser.signalCode !== null) {
          throw startError || new Error("Firefox exited before the prototype started.\n" + startupLog.trim());
        }
        try {
          session = await connect(port);
        } catch (error) {
          if (error.code !== "ECONNREFUSED") {
            throw error;
          }
          await delay(250);
        }
      }
      if (!session) {
        throw new Error("Firefox did not start its local automation connection.\n" + startupLog.trim());
      }
    }
    const { command } = session;
    await command("WebDriver:NewSession");
    await command("WebDriver:SetTimeouts", { script: 10000 });

    async function chrome(script, args = [], asynchronous = false) {
      await command("Marionette:SetContext", { value: "chrome" });
      try {
        return (await command(asynchronous ? "WebDriver:ExecuteAsyncScript" : "WebDriver:ExecuteScript",
          { script, args })).value;
      } finally {
        await command("Marionette:SetContext", { value: "content" });
      }
    }

    await chrome(`Services.wm.getMostRecentWindow("navigator:browser")
      .saveBackPrototype = (function () {${engine}})();`);

    async function tabs() {
      const handles = await command("WebDriver:GetWindowHandles");
      return chrome(`
        const [handles] = arguments;
        const { NavigableManager } = ChromeUtils.importESModule(
          "chrome://remote/content/shared/NavigableManager.sys.mjs"
        );
        const { TabManager } = ChromeUtils.importESModule(
          "chrome://remote/content/shared/TabManager.sys.mjs"
        );
        return handles.flatMap(handle => {
          const browser = NavigableManager.getBrowserById(handle);
          const context = browser?.browsingContext;
          const uri = context?.currentWindowGlobal?.documentURI ?? browser?.currentURI;
          if (!context || !["http", "https"].includes(uri?.scheme)) {
            return [];
          }
          const tab = TabManager.getTabForBrowsingContext(context);
          if (tab?.closing) {
            return [];
          }
          return [{
            handle,
            url: uri.spec,
            currentURL: browser.currentURI?.spec,
            title: browser.contentTitle || uri.host,
            lastAccessed: tab?.lastAccessed ?? 0,
            contextId: context.id,
            windowId: tab ? TabManager.getWindowForTab(tab)?.browsingContext?.id : null,
          }];
        });
      `, [handles]);
    }

    async function runLookup(action, inputs = []) {
      const result = await chrome(`
        const [action, inputs, done] = arguments;
        const windows = [...Services.wm.getEnumerator("navigator:browser")];
        const engine = windows.find(win => win.saveBackPrototype)?.saveBackPrototype;
        Promise.resolve().then(() => {
          if (!engine) {
            throw new Error("The original prototype window closed. Restart the launcher.");
          }
          return engine[action](inputs);
        }).then(
          value => done({ value: value ?? null }),
          error => done({ error: error.message })
        );
      `, [action, inputs], true);
      if (result.error) {
        throw new Error(result.error);
      }
      return result.value;
    }

    async function dispatch(request) {
      const { action, inputs, handle, mode, selector, overrides } = request;
      if (attached && action !== "summarize") {
        throw new Error("The existing-profile inspector only supports inspecting a tab.");
      }
      if (action === "tabs" || action === "summarize") {
        const connectedTabs = await tabs();
        const webTabs = connectedTabs.filter(tab => new URL(tab.url).origin !== origin);
        if (action === "tabs") {
          return webTabs;
        }
        const { inspectorId } = request;
        if (typeof inspectorId !== "string" || !/^[a-f0-9-]{36}$/.test(inspectorId)) {
          return { message: "Reload the inspector page and try again." };
        }
        const page = inspectorURL + "#" + inspectorId;
        const inspectorTab = connectedTabs.find(tab => tab.currentURL === page || tab.url === page);
        if (inspectorTab?.windowId == null) {
          return { message: "The connected Firefox session could not locate this inspector window." };
        }
        const [tab] = webTabs.filter(tab => tab.windowId === inspectorTab.windowId)
          .sort((a, b) => b.lastAccessed - a.lastAccessed);
        if (!tab) {
          return { message: "No other website tabs found in this Firefox window." };
        }
        const previous = (await command("WebDriver:GetWindowHandle")).value;
        await command("WebDriver:SwitchToWindow", { handle: tab.handle, focus: false });
        try {
          const { value: forms } = await command("WebDriver:ExecuteScript", {
            script: formReader,
            args: [tab.url],
            sandbox: "system",
          });
          return {
            title: tab.title,
            site: new URL(tab.url).host,
            forms: await runLookup("summarize", {
              forms,
              contextId: tab.contextId,
              origin: new URL(tab.url).origin,
            }),
          };
        } finally {
          await command("WebDriver:SwitchToWindow", { handle: previous, focus: false }).catch(() => {});
        }
      }
      if (action === "reset" || action === "list") {
        return runLookup(action);
      }
      if (["capture", "preview"].includes(action) && Array.isArray(inputs)) {
        return runLookup(action, inputs);
      }
      if (action !== "inspect" || !["capture", "preview"].includes(mode) ||
          typeof selector !== "string" || !selector || typeof handle !== "string") {
        throw new Error("Choose a form or a supported prototype action.");
      }
      const tab = (await tabs()).find(tab => tab.handle === handle && new URL(tab.url).origin !== origin);
      if (!tab) {
        throw new Error("That tab is no longer available. Refresh the tab list.");
      }
      const previous = (await command("WebDriver:GetWindowHandle")).value;
      await command("WebDriver:SwitchToWindow", { handle, focus: false });
      try {
        const result = (await command("WebDriver:ExecuteScript", {
          script: `${inputReader}
            const [selector, capture, overrides, expectedURL] = arguments;
            if (location.href !== expectedURL) {
              return { error: "The tab navigated. Refresh the tab list." };
            }
            const container = document.querySelector(selector);
            return container ? { inputs: readInputs(container, capture, overrides) } :
              { error: "No form or container matched that selector." };
          `,
          args: [selector, mode === "capture", overrides || {}, tab.url],
        })).value;
        if (result.error) {
          throw new Error(result.error);
        }
        return await runLookup(mode, result.inputs);
      } finally {
        await command("WebDriver:SwitchToWindow", { handle: previous, focus: false });
      }
    }

    server.on("request", async (request, response) => {
      const path = new URL(request.url, origin).pathname;
      if (request.headers.host !== host) {
        reply(response, 403, { error: "Use the localhost URL shown by the launcher." });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      if (request.method === "GET" &&
          (path === route + "/inspector.html" || (!attached && path === route + "/prototype-satchel.html"))) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        const inspectorPage = attached ? inspector.replace("<main>", '<main data-existing-profile>') : inspector;
        response.end(path.endsWith("/inspector.html") ? inspectorPage : html);
        return;
      }
      if (request.method !== "POST" || path !== route + "/api" ||
          request.headers.origin !== origin ||
          !request.headers["content-type"]?.startsWith("application/json")) {
        reply(response, 404, { error: "Open the prototype from the launcher." });
        return;
      }
      try {
        let body = "";
        request.setEncoding("utf8");
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 256_000) {
            reply(response, 413, { error: "Choose a smaller form to spot-check." });
            return;
          }
        }
        reply(response, 200, await schedule(() => dispatch(JSON.parse(body))));
      } catch (error) {
        reply(response, 400, { error: error.message });
      }
    });

    if (!attached) {
      await command("WebDriver:Navigate", { url: home });
      browser.on("exit", close);
    }
    return { home, command: (name, args) => schedule(() => command(name, args)), close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const demo = process.argv.includes("--demo");
    const attachIndex = process.argv.indexOf("--attach-port");
    if (demo && attachIndex !== -1) {
      throw new Error("Choose either --demo or --attach-port.");
    }
    const attachPort = demo ? undefined : attachIndex === -1 ? 2828 : Number(process.argv[attachIndex + 1]);
    const prototype = await launchPrototype({ headless: process.argv.includes("--headless"), attachPort });
    console.log((demo ? "Save Back demo: " : "Save Back Inspector: ") + prototype.home);
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, prototype.close);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
