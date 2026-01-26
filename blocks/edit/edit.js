import { Y, WebsocketProvider } from 'da-y-wrapper';
import getPathDetails from '../shared/pathDetails.js';
import { daFetch, getAuthToken } from '../shared/utils.js';
import { COLLAB_ORIGIN, DA_ORIGIN } from '../shared/constants.js';

import './da-title/da-title.js';
import './da-content/da-content.js';

let proseIndexPromise;
let prose;
let proseEl;
let wsProvider;

async function createEarlyConnection(path) {
  const ydoc = new Y.Doc();

  const server = COLLAB_ORIGIN;
  const roomName = `${DA_ORIGIN}${new URL(path).pathname}`;

  const opts = {
    protocols: ['yjs'],
    // Connect immediately - no artificial delay
    connect: true,
  };

  const token = await getAuthToken();
  if (token) {
    opts.protocols.push(token);
  }

  const provider = new WebsocketProvider(server, roomName, ydoc, opts);

  // Increase the max backoff time to 30 seconds. If connection error occurs,
  // the socket provider will try to reconnect quickly at the beginning
  // (exponential backoff starting with 100ms) and then every 30s.
  provider.maxBackoffTime = 30000;

  return { wsProvider: provider, ydoc };
}

export async function checkDoc(path) {
  return daFetch(path, { method: 'HEAD' });
}

async function createDoc(path) {
  const body = new FormData();
  const data = new Blob(['<body><header></header><main><div></div></main><footer></footer></body>'], { type: 'text/html' });
  body.append('data', data);
  const opts = { body, method: 'POST' };
  return daFetch(path, opts);
}

async function setUI(el) {
  const details = getPathDetails();
  if (!details) return;

  // Start HEAD check and WebSocket connection IMMEDIATELY in parallel
  const headPromise = checkDoc(details.sourceUrl);
  const wsPromise = createEarlyConnection(details.sourceUrl);

  document.title = `Edit ${details.name} - DA`;

  // Start loading prose module (can happen in parallel with network requests)
  if (!proseIndexPromise) {
    proseIndexPromise = import('./prose/index.js');
  }

  // Lazily load prose after the title has been added to DOM.
  if (!prose) prose = await proseIndexPromise;

  // Title area
  let daTitle = document.querySelector('da-title');
  if (!daTitle) {
    daTitle = document.createElement('da-title');
    daTitle.details = details;
    el.append(daTitle);
  } else {
    daTitle.details = details;
  }

  // Content area
  let daContent = document.querySelector('da-content');
  if (!daContent) {
    daContent = document.createElement('da-content');
    daContent.details = details;
    el.append(daContent);
  } else {
    daContent.details = details;
  }

  if (daContent.wsProvider) {
    daContent.wsProvider.disconnect({ data: 'Client navigation' });
    daContent.wsProvider = undefined;
  }

  const resp = await headPromise;

  let permissions;
  if (resp.status === 404) {
    const createResp = await createDoc(details.sourceUrl);
    permissions = createResp.permissions;
  } else {
    permissions = resp.permissions;
  }

  daTitle.permissions = permissions;
  daContent.permissions = permissions;

  const {
    proseEl: returnedProseEl,
    wsProvider: returnedWsProvider,
    loadDeferredPlugins,
  } = await prose.default({
    path: details.sourceUrl,
    permissions,
    wsPromise,
  });

  proseEl = returnedProseEl;
  wsProvider = returnedWsProvider;

  daContent.proseEl = proseEl;
  daContent.wsProvider = wsProvider;

  // Schedule deferred plugin loading after editor is attached and LCP completes
  // Wait for proseloaded event, then load deferred plugins
  const scheduleDeferredPlugins = () => {
    if ('requestIdleCallback' in window) {
      requestIdleCallback(loadDeferredPlugins, { timeout: 5000 });
    } else {
      setTimeout(loadDeferredPlugins, 100);
    }
  };

  // Listen for proseloaded on the daContent component
  daContent.addEventListener('proseloaded', () => {
    // Add extra delay to ensure LCP has completed
    setTimeout(scheduleDeferredPlugins, 100);
  }, { once: true });
}

export default async function init(el) {
  setUI(el);

  window.addEventListener('hashchange', () => {
    setUI(el);
  });
}
