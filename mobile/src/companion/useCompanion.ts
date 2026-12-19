// Connects the glasses to the appliance: sign-in, the capture queue, asking the agent and taking photos.
// Mount it once, at the app root, next to the Bluetooth session it reads from.
import BluetoothSdk, {
  type BatteryStatusEvent,
  type ButtonPressEvent,
  type HeadUpEvent,
  type LocalTranscriptionEvent,
  type TouchEvent,
} from '@mentra/bluetooth-sdk';
import { useBluetoothEvent, type GlassesRuntimeState } from '@mentra/bluetooth-sdk/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { CompanionApiError, createCompanionApi, type CompanionApi, type CompanionStatus } from './api';
import { callWithToken, currentAccessToken, signIn, signOut } from './auth';
import { ML_DSA_ALG, tokenAlg } from './tokenAlg';
import { normalizeApplianceUrl, normalizePortalIssuer } from './config';
import { loadQueueStore, loadSettings, saveQueueStore, saveSettings } from './persistence';
import { ScopedCaptureQueues } from './queue';
import {
  batteryRecord,
  buttonRecord,
  glassText,
  headRecord,
  speechRecord,
  statusRecord,
  Throttle,
  touchRecord,
  type CaptureRecord,
} from './records';
import { DEFAULT_SETTINGS, parseSettings, type CompanionSettings } from './settings';
import { formatError } from '../lib/feed';

/** How long a short press keeps the next spoken sentence for the agent. */
const ASK_WINDOW_MS = 20_000;
const FLUSH_INTERVAL_MS = 15_000;
const FLUSH_BATCH = 50;
const PERSIST_DELAY_MS = 1_000;
const HEAD_INTERVAL_MS = 30_000;
const BATTERY_INTERVAL_MS = 15 * 60_000;
const LOG_LIMIT = 30;

export type CompanionTone = 'neutral' | 'progress' | 'success' | 'warning' | 'danger';

export interface CompanionNotice {
  tone: CompanionTone;
  message: string;
}

export interface CompanionLogLine {
  id: number;
  text: string;
  tone: CompanionTone;
}

export type CaptureSource = 'captureSpeech' | 'captureInput' | 'captureDevice';

export interface CompanionController {
  settings: CompanionSettings;
  settingsLoaded: boolean;
  /** The signed-in owner as the appliance reports them, or null when signed out. */
  account: CompanionStatus | null;
  busy: string | null;
  notice: CompanionNotice | null;
  queueSize: number;
  lastAnswer: string | null;
  /** True for a short time after a short press, while the next sentence goes to the agent. */
  askArmed: boolean;
  glassesReady: boolean;
  log: CompanionLogLine[];
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  saveAddress(text: string): void;
  savePortalIssuer(text: string): Promise<void>;
  setCapture(enabled: boolean): void;
  setSource(source: CaptureSource, enabled: boolean): void;
  armAsk(): void;
  ask(text: string): Promise<void>;
  takePhoto(): Promise<void>;
  dismissNotice(): void;
}

interface EventHandlers {
  transcript(event: LocalTranscriptionEvent): void;
  button(event: ButtonPressEvent): void;
  touch(event: TouchEvent): void;
  head(event: HeadUpEvent): void;
  battery(event: BatteryStatusEvent): void;
}

const NO_HANDLERS: EventHandlers = {
  transcript: () => undefined,
  button: () => undefined,
  touch: () => undefined,
  head: () => undefined,
  battery: () => undefined,
};

export function useCompanion(glasses: GlassesRuntimeState): CompanionController {
  const glassesReady = glasses.connection.state === 'connected' && Boolean(glasses.connection.fullyBooted);

  const [settings, setSettings] = useState<CompanionSettings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [account, setAccount] = useState<CompanionStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<CompanionNotice | null>(null);
  const [queueSize, setQueueSize] = useState(0);
  const [lastAnswer, setLastAnswer] = useState<string | null>(null);
  const [askArmed, setAskArmed] = useState(false);
  const [logLines, setLogLines] = useState<CompanionLogLine[]>([]);
  const [headThrottle] = useState(() => new Throttle(HEAD_INTERVAL_MS));
  const [batteryThrottle] = useState(() => new Throttle(BATTERY_INTERVAL_MS));

  const settingsRef = useRef(settings);
  const accountRef = useRef(account);
  const readyRef = useRef(glassesReady);
  const queuesRef = useRef(new ScopedCaptureQueues());
  const apiRef = useRef<CompanionApi | null>(null);
  const askArmedRef = useRef(false);
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const micOnRef = useRef(false);
  const flushingRef = useRef(false);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sequenceRef = useRef(0);
  const logSequenceRef = useRef(0);
  const handlersRef = useRef<EventHandlers>(NO_HANDLERS);
  const previousReadyRef = useRef<boolean | null>(null);
  const accountRequestRef = useRef(0);

  const log = useCallback((text: string, tone: CompanionTone = 'neutral') => {
    logSequenceRef.current += 1;
    const line: CompanionLogLine = { id: logSequenceRef.current, text, tone };
    setLogLines((lines) => [line, ...lines].slice(0, LOG_LIMIT));
  }, []);

  const showNotice = useCallback((tone: CompanionTone, message: string) => setNotice({ tone, message }), []);

  const nextSequence = useCallback(() => {
    sequenceRef.current += 1;
    return sequenceRef.current;
  }, []);

  const persistQueues = useCallback(() => {
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    saveQueueStore(queuesRef.current.snapshot()).catch(() => log('Could not save the glasses queue on this phone.', 'warning'));
  }, [log]);

  const schedulePersist = useCallback(() => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      persistQueues();
    }, PERSIST_DELAY_MS);
  }, [persistQueues]);

  const forgetActiveAccount = useCallback(() => {
    accountRequestRef.current += 1;
    queuesRef.current.deactivate();
    accountRef.current = null;
    setAccount(null);
    setQueueSize(0);
    // Save immediately on sign-out or appliance change, including the old owner's queue.
    persistQueues();
  }, [persistQueues]);

  const enqueue = useCallback(
    (records: CaptureRecord[]) => {
      if (records.length === 0) {
        return;
      }
      const queue = queuesRef.current.activeQueue;
      if (!queue || !accountRef.current) return;
      const dropped = queue.add(records);
      setQueueSize(queue.size);
      if (dropped > 0) {
        log(`The queue is full, so ${dropped} of the oldest glasses records were dropped.`, 'warning');
      }
      schedulePersist();
    },
    [log, schedulePersist],
  );

  const updateSettings = useCallback((patch: Partial<CompanionSettings>) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    setSettings(next);
    saveSettings(next).catch(() => log('Could not save the companion settings on this phone.', 'warning'));
  }, [log]);

  // Load saved queues, but activate none until the appliance verifies a Portal subject.
  useEffect(() => {
    let cancelled = false;
    Promise.all([loadSettings(), loadQueueStore()])
      .then(([rawSettings, store]) => {
        if (cancelled) {
          return;
        }
        const loaded = parseSettings(rawSettings);
        settingsRef.current = loaded;
        setSettings(loaded);
        queuesRef.current = new ScopedCaptureQueues(store.saved);
        if (store.legacyPendingCount > 0) {
          log(`${store.legacyPendingCount} older glasses records have no account or appliance label and will not be sent automatically.`, 'warning');
        }
        setSettingsLoaded(true);
      })
      .catch(() => {
        if (!cancelled) {
          setSettingsLoaded(true);
          log('Could not read the saved companion settings, so the defaults are in use.', 'warning');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [log]);

  // One appliance client, for the address the user saved.
  const applianceUrl = settings.applianceUrl;
  const api = useMemo(() => (applianceUrl ? createCompanionApi({ baseUrl: applianceUrl }) : null), [applianceUrl]);
  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const refreshAccount = useCallback(async (): Promise<boolean> => {
    const requestId = ++accountRequestRef.current;
    const url = settingsRef.current.applianceUrl;
    const issuer = settingsRef.current.portalIssuer;
    if (!url) {
      forgetActiveAccount();
      return false;
    }
    // Bind the verification request to the address we will use as the queue scope.
    // The memoized client updates in a React effect and may still point at the
    // previous appliance immediately after Save address.
    const client = createCompanionApi({ baseUrl: url });
    const token = await currentAccessToken(issuer, url);
    if (!token) {
      if (requestId === accountRequestRef.current) forgetActiveAccount();
      return false;
    }
    try {
      // Status answers 200 either way, so an ML-DSA-65 token it did not accept counts as a refusal,
      // and is retried once with Ed25519 (Companion Hub ADR 004, decision 6).
      const status = await callWithToken(issuer, url, token, async (presented) => {
        const answer = await client.status(presented);
        if (!answer.authenticated && tokenAlg(presented) === ML_DSA_ALG) {
          throw new CompanionApiError(401, 'The appliance did not accept the ML-DSA-65 token.');
        }
        return answer;
      });
      if (requestId !== accountRequestRef.current || url !== settingsRef.current.applianceUrl ||
          issuer !== settingsRef.current.portalIssuer) return false;
      if (status.authenticated && status.user?.sub) {
        const queue = queuesRef.current.activate({ portalIssuer: issuer, applianceUrl: url, subject: status.user.sub });
        accountRef.current = status;
        setAccount(status);
        setQueueSize(queue.size);
        return true;
      } else {
        forgetActiveAccount();
        await signOut();
        showNotice('warning', 'This CI-Portal account does not own this appliance. Sign in with the owner account.');
      }
    } catch (error) {
      if (requestId !== accountRequestRef.current || url !== settingsRef.current.applianceUrl ||
          issuer !== settingsRef.current.portalIssuer) return false;
      if (error instanceof CompanionApiError && error.status === 401) {
        forgetActiveAccount();
        await signOut();
      } else {
        showNotice('warning', `Could not check your account: ${formatError(error)}`);
      }
    }
    return false;
  }, [forgetActiveAccount, showNotice]);

  useEffect(() => {
    if (settingsLoaded) {
      refreshAccount().catch(() => undefined);
    }
  }, [settingsLoaded, applianceUrl, settings.portalIssuer, refreshAccount]);

  // Stop the glasses microphone when the app goes away.
  useEffect(() => {
    return () => {
      if (micOnRef.current) {
        micOnRef.current = false;
        BluetoothSdk.setMicState(false).catch(() => undefined);
      }
    };
  }, []);

  const disarm = useCallback(() => {
    askArmedRef.current = false;
    setAskArmed(false);
    if (armTimerRef.current) {
      clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
  }, []);

  const armAsk = useCallback(() => {
    if (!accountRef.current) {
      showNotice('warning', 'Sign in to ask your companion.');
      return;
    }
    askArmedRef.current = true;
    setAskArmed(true);
    if (armTimerRef.current) {
      clearTimeout(armTimerRef.current);
    }
    armTimerRef.current = setTimeout(() => {
      armTimerRef.current = null;
      disarm();
    }, ASK_WINDOW_MS);
    log('Ready for your question. Say it within 20 seconds.');
  }, [disarm, log, showNotice]);

  const ask = useCallback(
    async (text: string) => {
      const question = text.trim();
      const client = apiRef.current;
      if (!question) {
        return;
      }
      if (!client) {
        showNotice('warning', 'Enter your appliance address first.');
        return;
      }
      setBusy('Asking your companion');
      try {
        const issuer = settingsRef.current.portalIssuer;
        const url = settingsRef.current.applianceUrl;
        const token = await currentAccessToken(issuer, url);
        if (!token) {
          showNotice('warning', 'Sign in to ask your companion.');
          return;
        }
        if (issuer !== settingsRef.current.portalIssuer || !accountRef.current) return;
        const reply = await callWithToken(issuer, url, token, (presented) => client.ask(presented, question, 'glasses'));
        setLastAnswer(reply.answer);
        log('Your companion answered.', 'success');
        if (readyRef.current) {
          try {
            await BluetoothSdk.displayText(glassText(reply.answer));
          } catch (error) {
            log(`Could not show the answer on the glasses: ${formatError(error)}`, 'warning');
          }
        }
      } catch (error) {
        showNotice('danger', `Could not reach your companion: ${formatError(error)}`);
      } finally {
        setBusy(null);
      }
    },
    [log, showNotice],
  );

  const flush = useCallback(async () => {
    const client = apiRef.current;
    const queues = queuesRef.current;
    const scope = queues.activeScope;
    const queue = queues.activeQueue;
    if (!client || !scope || !queue || !accountRef.current ||
      scope.applianceUrl !== settingsRef.current.applianceUrl ||
      scope.portalIssuer !== settingsRef.current.portalIssuer ||
      queue.size === 0 || flushingRef.current || !settingsRef.current.captureEnabled) {
      return;
    }
    if (!queue.canAttempt(Date.now())) {
      return;
    }
    flushingRef.current = true;
    try {
      const token = await currentAccessToken(scope.portalIssuer, scope.applianceUrl);
      if (!token) {
        if (queues.activeQueue === queue && queues.activeScope === scope) {
          forgetActiveAccount();
          showNotice('danger', 'Your sign-in expired. Sign in again to keep sending glasses data.');
        }
        return;
      }
      // A sign-out, account switch or address change may have happened while the token renewed.
      if (queues.activeQueue !== queue || queues.activeScope !== scope) return;
      const batch = queue.peek(FLUSH_BATCH);
      const result = await callWithToken(scope.portalIssuer, scope.applianceUrl, token, (presented) =>
        client.capture(presented, batch),
      );
      if (!result.memoryEnabled) {
        // Memory is off on the appliance, so nothing is kept. The batch is dropped, not retried.
        queue.remove(batch.map((record) => record.id));
        log('Memory is off on your appliance, so these glasses records were not kept.', 'warning');
      } else {
        queue.remove(result.saved);
        if (result.failed.length > 0) {
          queue.recordFailure(Date.now());
        } else {
          queue.recordSuccess();
        }
      }
    } catch (error) {
      if (error instanceof CompanionApiError && error.status === 401) {
        if (queues.activeQueue === queue && queues.activeScope === scope) {
          forgetActiveAccount();
          await signOut();
          showNotice('danger', 'Your sign-in expired. Sign in again to keep sending glasses data.');
        }
      } else {
        const delay = queue.recordFailure(Date.now());
        log(`Could not send glasses data. Trying again in ${Math.round(delay / 1000)} seconds.`, 'warning');
      }
    } finally {
      flushingRef.current = false;
      setQueueSize(queues.activeQueue?.size ?? 0);
      schedulePersist();
    }
  }, [forgetActiveAccount, log, schedulePersist, showNotice]);

  useEffect(() => {
    const timer = setInterval(() => {
      flush().catch(() => undefined);
    }, FLUSH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [flush]);

  const handlers = useMemo<EventHandlers>(
    () => ({
      transcript(event) {
        if (!event.isFinal) {
          return;
        }
        if (askArmedRef.current) {
          disarm();
          ask(event.text ?? '').catch(() => undefined);
          return;
        }
        const current = settingsRef.current;
        if (current.captureEnabled && current.captureSpeech) {
          enqueue(compact([speechRecord(event, Date.now(), nextSequence())]));
        }
      },
      button(event) {
        const current = settingsRef.current;
        if (current.captureEnabled && current.captureInput) {
          enqueue([buttonRecord(event, Date.now(), nextSequence())]);
        }
        if (event.pressType === 'short') {
          armAsk();
        } else {
          disarm();
        }
      },
      touch(event) {
        const current = settingsRef.current;
        if (current.captureEnabled && current.captureInput) {
          enqueue([touchRecord(event, Date.now(), nextSequence())]);
        }
      },
      head(event) {
        const current = settingsRef.current;
        const now = Date.now();
        if (current.captureEnabled && current.captureInput && headThrottle.allow(now)) {
          enqueue([headRecord(event.up, now, nextSequence())]);
        }
      },
      battery(event) {
        const current = settingsRef.current;
        const now = Date.now();
        if (current.captureEnabled && current.captureDevice && batteryThrottle.allow(now)) {
          enqueue([batteryRecord(event, now, nextSequence())]);
        }
      },
    }),
    [ask, armAsk, batteryThrottle, disarm, enqueue, headThrottle, nextSequence],
  );

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useBluetoothEvent('local_transcription', (event) => handlersRef.current.transcript(event));
  useBluetoothEvent('button_press', (event) => handlersRef.current.button(event));
  useBluetoothEvent('touch_event', (event) => handlersRef.current.touch(event));
  useBluetoothEvent('head_up', (event) => handlersRef.current.head(event));
  useBluetoothEvent('battery_status', (event) => handlersRef.current.battery(event));

  // Record connection changes after the first reading, so a restored connection is not logged as new.
  useEffect(() => {
    readyRef.current = glassesReady;
    const previous = previousReadyRef.current;
    previousReadyRef.current = glassesReady;
    if (previous === null || previous === glassesReady) {
      return;
    }
    const current = settingsRef.current;
    if (current.captureEnabled && current.captureDevice) {
      enqueue([statusRecord(glassesReady ? 'Glasses connected and ready.' : 'Glasses disconnected.', Date.now(), nextSequence())]);
    }
    if (!glassesReady) {
      disarm();
    }
  }, [disarm, enqueue, glassesReady, nextSequence]);

  // The microphone runs while the glasses are ready and either capture or a question needs it.
  useEffect(() => {
    const wanted = Boolean(account) && glassesReady && ((settings.captureEnabled && settings.captureSpeech) || askArmed);
    if (wanted === micOnRef.current) {
      return;
    }
    micOnRef.current = wanted;
    const change = wanted ? BluetoothSdk.setMicState(true, true, true, false) : BluetoothSdk.setMicState(false);
    change.catch((error: unknown) => {
      micOnRef.current = !wanted;
      log(`Could not ${wanted ? 'start' : 'stop'} the glasses microphone: ${formatError(error)}`, 'danger');
    });
  }, [account, askArmed, glassesReady, log, settings.captureEnabled, settings.captureSpeech]);

  const saveAddress = useCallback(
    (text: string) => {
      const normalized = normalizeApplianceUrl(text);
      if (!normalized) {
        showNotice(
          'warning',
          'Enter an https address, such as https://ci-mentra.example.ts.net. Plain http works only for localhost.',
        );
        return;
      }
      if (normalized !== settingsRef.current.applianceUrl) forgetActiveAccount();
      updateSettings({ applianceUrl: normalized });
      log(`Appliance set to ${normalized}.`);
    },
    [forgetActiveAccount, log, showNotice, updateSettings],
  );

  const savePortalIssuer = useCallback(async (text: string) => {
    const normalized = normalizePortalIssuer(text);
    if (!normalized) {
      showNotice('warning', 'Enter an https Portal address. Plain http works only for localhost.');
      return;
    }
    if (normalized === settingsRef.current.portalIssuer) return;
    forgetActiveAccount();
    try {
      await signOut();
      updateSettings({ portalIssuer: normalized });
      log(`Portal set to ${normalized}. Sign in again to use this account.`, 'success');
    } catch (error) {
      showNotice('danger', `Could not change Portal: ${formatError(error)}`);
    }
  }, [forgetActiveAccount, log, showNotice, updateSettings]);

  const setCapture = useCallback(
    (enabled: boolean) => {
      updateSettings({ captureEnabled: enabled });
      log(enabled ? 'Capture to memory is on.' : 'Capture to memory is off. Nothing new is stored.', enabled ? 'success' : 'neutral');
    },
    [log, updateSettings],
  );

  const setSource = useCallback(
    (source: CaptureSource, enabled: boolean) => {
      updateSettings({ [source]: enabled } as Partial<CompanionSettings>);
    },
    [updateSettings],
  );

  const signInAction = useCallback(async () => {
    if (!apiRef.current) {
      showNotice('warning', 'Enter your appliance address first, so the app knows where to send your data.');
      return;
    }
    setBusy('Signing in');
    try {
      forgetActiveAccount();
      await signIn(settingsRef.current.portalIssuer, settingsRef.current.applianceUrl);
      if (await refreshAccount()) log('Signed in to CI-Portal.', 'success');
    } catch (error) {
      showNotice('danger', `Sign-in did not finish: ${formatError(error)}`);
    } finally {
      setBusy(null);
    }
  }, [forgetActiveAccount, log, refreshAccount, showNotice]);

  const signOutAction = useCallback(async () => {
    forgetActiveAccount();
    await signOut();
    disarm();
    log('Signed out. Pending glasses data stays on this phone for this account and appliance only.');
  }, [disarm, forgetActiveAccount, log]);

  const takePhoto = useCallback(async () => {
    const client = apiRef.current;
    if (!client || !accountRef.current) {
      showNotice('warning', 'Sign in and set your appliance address first.');
      return;
    }
    if (!readyRef.current) {
      showNotice('warning', 'Connect your glasses first.');
      return;
    }
    setBusy('Taking a photo');
    try {
      const issuer = settingsRef.current.portalIssuer;
      const token = await currentAccessToken(issuer, settingsRef.current.applianceUrl);
      if (!token) {
        showNotice('warning', 'Sign in again to send the photo.');
        return;
      }
      if (issuer !== settingsRef.current.portalIssuer || !accountRef.current) return;
      // The glasses send the photo through the phone to the appliance's photo endpoint, with this token.
      await BluetoothSdk.requestPhoto({
        size: 'medium',
        webhookUrl: client.photoUploadUrl(),
        authToken: token,
        transferMethod: 'ble',
        sound: true,
        save: false,
        exposureTimeNs: null,
        iso: null,
      });
      log('Photo sent to your appliance.', 'success');
    } catch (error) {
      showNotice('danger', `The photo did not finish: ${formatError(error)}`);
    } finally {
      setBusy(null);
    }
  }, [log, showNotice]);

  const dismissNotice = useCallback(() => setNotice(null), []);

  return {
    settings,
    settingsLoaded,
    account,
    busy,
    notice,
    queueSize,
    lastAnswer,
    askArmed,
    glassesReady,
    log: logLines,
    signIn: signInAction,
    signOut: signOutAction,
    saveAddress,
    savePortalIssuer,
    setCapture,
    setSource,
    armAsk,
    ask,
    takePhoto,
    dismissNotice,
  };
}

function compact(records: Array<CaptureRecord | null>): CaptureRecord[] {
  return records.filter((record): record is CaptureRecord => record !== null);
}
