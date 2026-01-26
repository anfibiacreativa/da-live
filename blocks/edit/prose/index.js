/* eslint-disable max-classes-per-file */
// Core ProseMirror - these come from da-y-wrapper bundle, already loaded
import {
  EditorState,
  EditorView,
  buildKeymap,
  keymap,
  baseKeymap,
  tableEditing,
  columnResizing,
  fixTables,
  liftListItem,
  sinkListItem,
  gapCursor,
  TextSelection,
  NodeSelection,
  Plugin,
  Y,
  WebsocketProvider,
  ySyncPlugin,
  yCursorPlugin,
  yUndoPlugin,
} from 'da-y-wrapper';

// Essential imports only - needed for connection setup
import { COLLAB_ORIGIN, DA_ORIGIN } from '../../shared/constants.js';
import { getAuthToken } from '../../shared/utils.js';

// Plugin caches
let essentialPlugins = null;
let deferredPlugins = null;

/**
 * Load essential plugins needed for basic editor functionality.
 * These load immediately to get the editor working ASAP.
 */
async function loadEssentialPlugins() {
  if (essentialPlugins) return essentialPlugins;

  const [
    helpersMod,
    schemaMod,
    keyHandlersMod,
    editMod,
  ] = await Promise.all([
    import('../utils/helpers.js'),
    import('./schema.js'),
    import('./plugins/keyHandlers.js'),
    import('../edit.js'),
  ]);

  essentialPlugins = {
    debounce: helpersMod.debounce,
    initDaMetadata: helpersMod.initDaMetadata,
    getSchema: schemaMod.getSchema,
    handleTableBackspace: keyHandlersMod.handleTableBackspace,
    handleTableTab: keyHandlersMod.handleTableTab,
    getEnterInputRulesPlugin: keyHandlersMod.getEnterInputRulesPlugin,
    getURLInputRulesPlugin: keyHandlersMod.getURLInputRulesPlugin,
    handleUndo: keyHandlersMod.handleUndo,
    handleRedo: keyHandlersMod.handleRedo,
    checkDoc: editMod.checkDoc,
  };

  return essentialPlugins;
}

/**
 * Load deferred plugins (menus, image features, etc).
 * These are loaded after the editor is functional to avoid blocking initial render.
 */
async function loadDeferredPlugins() {
  if (deferredPlugins) return deferredPlugins;

  const [
    menuMod,
    linkItemMod,
    codemarkMod,
    imageDropMod,
    imageFocalPointMod,
    linkConverterMod,
    sectionPasteHandlerMod,
    base64UploaderMod,
    daLibraryMod,
    slashMenuMod,
    linkMenuMod,
    diffUtilsMod,
  ] = await Promise.all([
    import('./plugins/menu/menu.js'),
    import('./plugins/menu/linkItem.js'),
    import('./plugins/codemark.js'),
    import('./plugins/imageDrop.js'),
    import('./plugins/imageFocalPoint.js'),
    import('./plugins/linkConverter.js'),
    import('./plugins/sectionPasteHandler.js'),
    import('./plugins/base64uploader.js'),
    import('../da-library/da-library.js'),
    import('./plugins/slashMenu/slashMenu.js'),
    import('./plugins/linkMenu/linkMenu.js'),
    import('./diff/diff-utils.js'),
  ]);

  deferredPlugins = {
    menu: menuMod.default,
    getHeadingKeymap: menuMod.getHeadingKeymap,
    linkItem: linkItemMod.linkItem,
    codemark: codemarkMod.default,
    imageDrop: imageDropMod.default,
    imageFocalPoint: imageFocalPointMod.default,
    linkConverter: linkConverterMod.default,
    sectionPasteHandler: sectionPasteHandlerMod.default,
    base64Uploader: base64UploaderMod.default,
    toggleLibrary: daLibraryMod.default,
    slashMenu: slashMenuMod.default,
    linkMenu: linkMenuMod.default,
    getDiffClass: diffUtilsMod.getDiffClass,
    checkForLocNodes: diffUtilsMod.checkForLocNodes,
    addActiveView: diffUtilsMod.addActiveView,
  };

  return deferredPlugins;
}

let lastCursorPosition = null;

function createDispatchTransaction(plugins) {
  return function dispatchTransaction(transaction) {
    if (!window.view) return;

    const newState = window.view.state.apply(transaction);
    window.view.updateState(newState);

    if (transaction.docChanged && plugins.checkForLocNodes) {
      plugins.debounce(plugins.checkForLocNodes, 500)(window.view);
    }
  };
}

function setPreviewBody() {
  const daPreview = document.querySelector('da-content').shadowRoot.querySelector('da-preview');
  if (!daPreview) return;
  daPreview.setBody();
}

function trackCursorAndChanges() {
  let lastCursorPos = null;
  let lastBlockPos = null;
  let updateTimeout = null;
  let pendingDocChange = false;

  const schedulePreviewUpdate = () => {
    if (updateTimeout) clearTimeout(updateTimeout);

    updateTimeout = setTimeout(() => {
      setPreviewBody();
      pendingDocChange = false;
      updateTimeout = null;
    }, 500);
  };

  const getBlockPosition = (state, pos) => {
    // Resolve the position to get context about where it is in the document
    const $pos = state.doc.resolve(pos);

    // Find the depth of the nearest block-level node
    // Start from the deepest position and walk up to find a block
    for (let d = $pos.depth; d > 0; d -= 1) {
      const node = $pos.node(d);
      if (node.isBlock) {
        // Return the position before this block node
        return $pos.before(d);
      }
    }

    // Fallback to the position itself
    return pos;
  };

  return new Plugin({
    view() {
      return {
        update(view, prevState) {
          const docChanged = view.state.doc !== prevState.doc;

          if (docChanged) {
            // Document changed - schedule update after 500ms of no changes
            pendingDocChange = true;
            schedulePreviewUpdate();
            return;
          }

          // Only track cursor if no pending document changes
          if (pendingDocChange) return;

          const { from, to } = view.state.selection;
          const isNodeSelection = view.state.selection instanceof NodeSelection;

          // Don't update during text selection (when from !== to),
          // but allow node selections (like images)
          if (from !== to && !isNodeSelection) return;

          const currentPos = `${from}-${to}`;
          const currentBlockPos = getBlockPosition(view.state, from);

          // Only update if cursor position actually changed
          if (currentPos !== lastCursorPos) {
            // Only set preview body if:
            // 1. We had a lastCursorPos (not the first position)
            // 2. AND the block changed (moved to a different block/row)
            if (lastCursorPos && currentBlockPos !== lastBlockPos) {
              setPreviewBody();
            }
            lastCursorPos = currentPos;
            lastBlockPos = currentBlockPos;
          }
        },
      };
    },
  });
}

function onWsSync(wsProvider, callback) {
  if (wsProvider.synced) {
    setTimeout(callback, 0);
    return;
  }
  const handleSynced = (isSynced) => {
    if (isSynced) {
      setTimeout(callback, 0);
      wsProvider.off('synced', handleSynced);
    }
  };
  wsProvider.on('synced', handleSynced);
}

function handleProseLoaded(editor, wsProvider) {
  onWsSync(wsProvider, () => {
    const daEditor = editor.getRootNode().host;
    const opts = { bubbles: true, composed: true };
    const event = new CustomEvent('proseloaded', opts);
    daEditor.dispatchEvent(event);
  });
}

function handleAwarenessUpdates(wsProvider, daTitle, win, path, plugins) {
  const users = new Set();

  wsProvider.awareness.on('update', (delta) => {
    delta.added.forEach((u) => users.add(u));
    delta.updated.forEach((u) => users.add(u));
    delta.removed.forEach((u) => users.delete(u));

    // Don't show the current user
    users.delete(wsProvider.awareness.clientID);

    const awarenessStates = wsProvider.awareness.getStates();
    const userMap = new Map();
    [...users].forEach((u, i) => {
      const userInfo = awarenessStates.get(u)?.user;
      if (!userInfo?.id) {
        userMap.set(`anonymous-${u}`, 'Anonymous');
      } else {
        userMap.set(`${userInfo.id}-${i}`, userInfo.name);
      }
    });
    daTitle.collabUsers = [...userMap.values()].sort();
  });

  wsProvider.on('status', (st) => { daTitle.collabStatus = st.status; });

  wsProvider.on('connection-close', async () => {
    const resp = await plugins.checkDoc(path);
    if (resp.status === 404) {
      const split = window.location.hash.slice(2).split('/');
      split.pop();
      // Navigate to the parent folder
      window.location.replace(`/#/${split.join('/')}`);
    }
  });
  win.addEventListener('online', () => { daTitle.collabStatus = 'online'; });
  win.addEventListener('offline', () => { daTitle.collabStatus = 'offline'; });
  const DISCONNECT_TIMEOUT = 10 * 60 * 1000;
  let disconnectTimeout = null;
  win.addEventListener('focus', () => {
    // cancel any pending disconnect
    if (disconnectTimeout) clearTimeout(disconnectTimeout);
    wsProvider.connect();
  });
  win.addEventListener('blur', () => {
    if (disconnectTimeout) clearTimeout(disconnectTimeout);
    disconnectTimeout = setTimeout(() => {
      wsProvider.disconnect();
    }, DISCONNECT_TIMEOUT);
  });
}

export function createAwarenessStatusWidget(wsProvider, win, path, plugins) {
  const daTitle = win.document.querySelector('da-title');
  handleAwarenessUpdates(wsProvider, daTitle, win, path, plugins);
  return daTitle;
}

function registerErrorHandler(ydoc) {
  ydoc.on('update', () => {
    const errorMap = ydoc.getMap('error');
    if (errorMap && errorMap.size > 0) {
      // eslint-disable-next-line no-console
      console.log('Error from server', JSON.stringify(errorMap));
      errorMap.clear();
    }
  });
}

function generateColor(name, hRange = [0, 360], sRange = [60, 80], lRange = [40, 60]) {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    // eslint-disable-next-line no-bitwise
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  hash = Math.abs(hash);
  const normalizeHash = (min, max) => Math.floor((hash % (max - min)) + min);
  const h = normalizeHash(hRange[0], hRange[1]);
  const s = normalizeHash(sRange[0], sRange[1]);
  const l = normalizeHash(lRange[0], lRange[1]) / 100;
  const a = (s * Math.min(l, 1 - l)) / 100;
  const f = (n) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

function storeCursorPosition(view) {
  const { from, to } = view.state.selection;
  lastCursorPosition = { from, to };
}

function restoreCursorPosition(view) {
  if (lastCursorPosition) {
    const { from, to } = lastCursorPosition;
    const docSize = view.state.doc.content.size;
    if (from <= docSize && to <= docSize) {
      const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to));
      view.dispatch(tr);
    } else {
      lastCursorPosition = null;
    }
  }
}

function addSyncedListener(wsProvider, canWrite) {
  onWsSync(wsProvider, () => {
    if (canWrite) {
      const pm = document.querySelector('da-content')?.shadowRoot
        .querySelector('da-editor')?.shadowRoot.querySelector('.ProseMirror');
      if (pm) pm.contentEditable = 'true';
    }
  });
}

export async function createConnection(path) {
  const ydoc = new Y.Doc();

  const server = COLLAB_ORIGIN;
  const roomName = `${DA_ORIGIN}${new URL(path).pathname}`;

  const opts = {
    protocols: ['yjs'],
    // Legacy/fallback: delayed connection. Main path uses createEarlyConnection in edit.js
    connect: false,
  };

  const token = await getAuthToken();
  if (token) {
    opts.protocols.push(token);
  }

  const wsProvider = new WebsocketProvider(server, roomName, ydoc, opts);

  // Increase the max backoff time to 30 seconds. If connection error occurs,
  // the socket provider will try to reconnect quickly at the beginning
  // (exponential backoff starting with 100ms) and then every 30s.
  wsProvider.maxBackoffTime = 30000;

  return { wsProvider, ydoc };
}

export default async function initProse({ path, permissions, wsPromise }) {
  // Destroy ProseMirror if it already exists - GH-212
  if (window.view) {
    window.view.destroy();
    delete window.view;
  }
  const editor = document.createElement('div');
  editor.className = 'da-prose-mirror';

  // Load essential plugins immediately
  const essential = await loadEssentialPlugins();

  const schema = essential.getSchema();
  const dispatchTransaction = createDispatchTransaction(essential);

  const canWrite = permissions.some((permission) => permission === 'write');

  const { wsProvider, ydoc } = await wsPromise;
  addSyncedListener(wsProvider, canWrite);
  // WebSocket is already connected from createEarlyConnection in edit.js

  createAwarenessStatusWidget(wsProvider, window, path, essential);
  registerErrorHandler(ydoc);

  const yXmlFragment = ydoc.getXmlFragment('prosemirror');

  if (window.adobeIMS?.isSignedInUser()) {
    window.adobeIMS.getProfile().then((profile) => {
      wsProvider.awareness.setLocalStateField('user', {
        color: generateColor(profile.email || profile.userId),
        name: profile.displayName,
        id: profile.userId,
      });
    });
  } else {
    wsProvider.awareness.setLocalStateField('user', {
      color: generateColor(`${wsProvider.awareness.clientID}`),
      name: 'Anonymous',
      id: `anonymous-${wsProvider.awareness.clientID}}`,
    });
  }

  // Essential plugins only - editor loads fast with basic functionality
  const plugins = [
    ySyncPlugin(yXmlFragment),
    yCursorPlugin(wsProvider.awareness),
    yUndoPlugin(),
    trackCursorAndChanges(),
    columnResizing(),
    essential.getEnterInputRulesPlugin(dispatchTransaction),
    essential.getURLInputRulesPlugin(),
    keymap(buildKeymap(schema)),
    keymap({ Backspace: essential.handleTableBackspace }),
    keymap(baseKeymap),
    keymap({
      'Mod-z': essential.handleUndo,
      'Mod-y': essential.handleRedo,
      'Mod-Shift-z': essential.handleRedo,
    }),
    keymap({
      Tab: essential.handleTableTab(1),
      'Shift-Tab': essential.handleTableTab(-1),
    }),
    keymap({
      Tab: sinkListItem(schema.nodes.list_item),
      'Shift-Tab': liftListItem(schema.nodes.list_item),
    }),
    gapCursor(),
    tableEditing(),
  ];

  let state = EditorState.create({ schema, plugins });

  const fix = fixTables(state);
  if (fix) state = state.apply(fix.setMeta('addToHistory', false));

  window.view = new EditorView(editor, {
    state,
    dispatchTransaction,
    nodeViews: {},
    handleDOMEvents: {
      blur: (view) => {
        storeCursorPosition(view);
        return false;
      },
      focus: (view) => {
        restoreCursorPosition(view);
        return false;
      },
    },
    editable() { return canWrite; },
  });

  // yMap for storing document metadata (not synced to ProseMirror doc.attrs)
  essential.initDaMetadata(ydoc.getMap('daMetadata'));

  handleProseLoaded(editor, wsProvider);

  document.execCommand('enableObjectResizing', false, 'false');
  document.execCommand('enableInlineTableEditing', false, 'false');

  // Return deferred plugin loader to be called after editor is attached and LCP completes
  const deferredPluginLoader = async () => {
    const deferred = await loadDeferredPlugins();

    // Augment essential plugins with deferred functions for dispatchTransaction
    essential.checkForLocNodes = deferred.checkForLocNodes;
    essential.getDiffClass = deferred.getDiffClass;
    essential.addActiveView = deferred.addActiveView;

    // Add diff node views
    window.view.setProps({
      nodeViews: {
        diff_added(node, view, getPos) {
          const LocAddedView = deferred.getDiffClass('da-diff-added', essential.getSchema, dispatchTransaction, { isUpstream: false });
          return new LocAddedView(node, view, getPos);
        },
        diff_deleted(node, view, getPos) {
          const LocDeletedView = deferred.getDiffClass('da-diff-deleted', essential.getSchema, dispatchTransaction, { isUpstream: true });
          return new LocDeletedView(node, view, getPos);
        },
      },
    });

    // Register view for global dialog management
    deferred.addActiveView(window.view);

    // Check for initial regional edits
    deferred.checkForLocNodes(window.view);

    // Add deferred plugins to the editor
    const deferredPluginList = [
      deferred.slashMenu(),
      deferred.linkMenu(),
      deferred.imageDrop(schema),
      deferred.linkConverter(schema),
      deferred.sectionPasteHandler(schema),
      deferred.base64Uploader(schema),
      deferred.codemark(),
      keymap({
        'Mod-Shift-l': deferred.toggleLibrary,
        'Mod-k': (editorState, dispatch, view) => {
          const linkMarkType = editorState.schema.marks.link;
          const linkMenuItem = deferred.linkItem(linkMarkType);
          return linkMenuItem.spec.run(editorState, dispatch, view);
        },
        ...deferred.getHeadingKeymap(schema),
      }),
    ];

    if (canWrite) {
      deferredPluginList.unshift(deferred.menu);
      deferredPluginList.push(deferred.imageFocalPoint());
    }

    // Reconfigure editor with all plugins
    const allPlugins = [...window.view.state.plugins, ...deferredPluginList];
    const newState = window.view.state.reconfigure({ plugins: allPlugins });
    window.view.updateState(newState);
  };

  return { proseEl: editor, wsProvider, loadDeferredPlugins: deferredPluginLoader };
}
