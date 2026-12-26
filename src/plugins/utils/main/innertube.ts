import { runInContext } from 'node:vm';

import {
  base64ToU8,
  BG,
  buildURL,
  getHeaders,
  u8ToBase64,
  type BgConfig,
  type WebPoSignalOutput,
} from 'bgutils-js';
import { Innertube, Platform, UniversalCache, type Types } from 'youtubei.js';

import { getNetFetchAsFetch } from './fetch';

import type { BrowserWindow } from 'electron';

const evalShim = (
  data: Types.BuildScriptResult,
  env: Record<string, Types.VMPrimative>,
) => {
  const properties = [];

  if (env.n) {
    properties.push(`n: exportedVars.nFunction("${env.n}")`);
  }

  if (env.sig) {
    properties.push(`sig: exportedVars.sigFunction("${env.sig}")`);
  }

  const code = `${data.output}\nreturn { ${properties.join(', ')} }`;

  // oxlint-disable-next-line typescript/no-unsafe-return,typescript/no-implied-eval,typescript/no-unsafe-call
  return new Function(code)();
};

export const getCookieFromWindow = async (win: BrowserWindow) => {
  return (
    await win.webContents.session.cookies.get({
      url: 'https://music.youtube.com',
    })
  )
    .map((it) => it.name + '=' + it.value)
    .join(';');
};

/**
 * Creates an Innertube client using the window's cookies, with a PO token
 * generated through BotGuard when possible (needed to fetch streams).
 */
const TOKEN_ATTEMPTS = 10;

type Minter = (identifier: string) => Promise<string>;

/** BotGuard runs in happy-dom's own VM context, which it needs to mint too */
const createMinter = async (
  identifier: string,
  requestKey: string,
): Promise<Minter> => {
  const window = new (await import('happy-dom')).Window();
  try {
    const bgConfig: BgConfig = {
      fetch: getNetFetchAsFetch(),
      globalObj: window,
      identifier,
      requestKey,
    };
    const challenge = await BG.Challenge.create(bgConfig);
    const interpreterJavascript =
      challenge?.interpreterJavascript
        .privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!challenge || !interpreterJavascript) {
      throw new Error('Could not get the BotGuard challenge');
    }
    runInContext(interpreterJavascript, window);

    const botguard = await BG.BotGuardClient.create({
      program: challenge.program,
      globalName: challenge.globalName,
      globalObj: window,
    });
    // BotGuard only fills arrays of its own realm
    const webPoSignalOutput = runInContext('[]', window) as WebPoSignalOutput;
    const botguardResponse = await botguard.snapshot({ webPoSignalOutput });
    const response = await bgConfig.fetch(buildURL('GenerateIT', false), {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify([requestKey, botguardResponse]),
    });
    const [integrityToken] = (await response.json()) as [string];
    // WebPoMinter refuses functions of another realm, so without it
    const mint = await webPoSignalOutput[0]?.(base64ToU8(integrityToken));
    if (typeof mint !== 'function') {
      throw new Error('Could not create the PO token minter');
    }
    return async (binding) => {
      const token = await mint(new TextEncoder().encode(binding));
      if (!token) throw new Error('Could not mint a PO token');
      return u8ToBase64(new Uint8Array(token), true);
    };
  } catch (error) {
    await window.happyDOM.close();
    throw error;
  }
};

const minters = new WeakMap<Innertube, Minter>();

/**
 * A PO token bound to a video: streams of the music client answer 403 past
 * the start (or altogether) without one
 */
export const mintPoToken = (yt: Innertube, videoId: string) =>
  minters.get(yt)?.(videoId);

export const createInnertube = async (win: BrowserWindow) => {
  Platform.shim.eval = evalShim;

  const yt = await Innertube.create({
    cache: new UniversalCache(false),
    cookie: await getCookieFromWindow(win),
    generate_session_locally: true,
    fetch: getNetFetchAsFetch(),
  });

  const requestKey = 'O43z0dpjhgX20SCx4KAo';
  const visitorData = yt.session.context.client.visitorData;

  if (visitorData) {
    // BotGuard fails at random under happy-dom, half the time or more, but
    // an attempt only takes a fraction of a second
    for (let attempt = 1; attempt <= TOKEN_ATTEMPTS; attempt++) {
      try {
        const minter = await createMinter(visitorData, requestKey);
        yt.session.po_token = await minter(visitorData);
        minters.set(yt, minter);
        break;
      } catch (error) {
        if (attempt === TOKEN_ATTEMPTS) {
          console.warn('Could not create a PO token', error);
        }
      }
    }
  }

  return yt;
};
