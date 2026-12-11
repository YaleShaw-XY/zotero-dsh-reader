/* eslint-disable no-undef */
// Zotero 7 bootstrap for dsh-zotero-reader.
//
// The plugin is a thin chrome-side bridge:
//   * it serves a small HTTP API on Zotero's own local server (127.0.0.1:23119)
//     so DeepSeek Harness can read the current reader context, the PDF text and
//     the item notes, and write notes back;
//   * it embeds the DeepSeek Harness web UI in a right-side pane (a remote
//     <browser>), and routes selection/screenshot questions into the DSH session
//     bound to the item the user is reading.

var chromeHandle;

function blog(msg) {
  try {
    var f = Services.dirsvc.get("TmpD", Components.interfaces.nsIFile);
    f.append("dsh-ztr-boot.log");
    var fo = Components.classes["@mozilla.org/network/file-output-stream;1"]
      .createInstance(Components.interfaces.nsIFileOutputStream);
    fo.init(f, 0x02 | 0x08 | 0x10, 0o666, 0);
    var line = new Date().toISOString() + " " + msg + "\n";
    fo.write(line, line.length);
    fo.close();
  } catch (e) {
    // logging must never break startup
  }
}

function install(data, reason) {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  blog(`startup reason=${reason} rootURI=${rootURI}`);
  if (reason === APP_SHUTDOWN) return;

  var aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
    .getService(Components.interfaces.amIAddonManagerStartup);
  var manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "dsh-zotero-reader", rootURI + "content/"],
  ]);

  const ctx = { rootURI, pluginID: id, version };
  ctx._globalThis = ctx;
  for (const script of [
    "content/markdown.js",
    "content/text.js",
    "content/items.js",
    "content/notes.js",
    "content/screenshot.js",
    "content/pane.js",
    "content/dsh-zotero-reader.js",
  ]) {
    blog(`loading ${script}`);
    try {
      Services.scriptloader.loadSubScript(`${rootURI}${script}`, ctx);
      blog(`loaded ${script}`);
    } catch (e) {
      blog(`FAILED ${script}: ${e && e.message}\n${e && e.stack}`);
      Zotero.logError(e);
    }
  }
  blog("scripts loaded; has DSHZotero=" + Boolean(Zotero.DSHZotero));
  try {
    await Zotero.DSHZotero.hooks.onStartup();
    blog("onStartup ok");
  } catch (e) {
    blog("onStartup FAILED: " + (e && e.message) + "\n" + (e && e.stack));
    Zotero.logError(e);
  }
}

async function onMainWindowLoad({ window }, reason) {
  await Zotero.DSHZotero?.hooks.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, reason) {
  await Zotero.DSHZotero?.hooks.onMainWindowUnload(window);
}

async function shutdown({ id, version, resourceURI, rootURI }, reason) {
  await Zotero.DSHZotero?.hooks.onShutdown();

  if (reason === APP_SHUTDOWN) return;

  if (chromeHandle) {
    chromeHandle.destruct();
    chromeHandle = null;
  }
}

async function uninstall(data, reason) {}
