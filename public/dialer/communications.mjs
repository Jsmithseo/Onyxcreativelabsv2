const endpoint = '/api/operations/twilio';
let sdkLoading;

async function request(path, { workspace, body, signal } = {}) {
  const headers = new Headers();
  if (workspace === 'bdr') headers.set('X-Onyx-Workspace', 'bdr');
  if (body) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${endpoint}/${path}`, {
    headers, signal, cache: 'no-store',
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Twilio is temporarily unavailable.');
  return data;
}

export function communicationsStatus() {
  return request('status');
}

function loadVoiceSdk() {
  if (sdkLoading) return sdkLoading;
  sdkLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${endpoint}/voice-sdk`;
    script.onload = () => {
      if (window.Twilio?.Device) resolve(window.Twilio.Device);
      else reject(new Error('Unable to load browser calling.'));
    };
    script.onerror = () => reject(new Error('Unable to load browser calling.'));
    document.head.append(script);
  }).catch((error) => {
    sdkLoading = null;
    throw error;
  });
  return sdkLoading;
}

function voiceErrorMessage(error, connected) {
  if (error?.name === 'NotAllowedError' || error?.code === 31401) {
    return 'Allow microphone access for Onyx in your browser, then try again.';
  }
  if (error?.name === 'NotFoundError' || error?.code === 31402) {
    return 'Onyx could not use your microphone. Check that it is connected and available, then try again.';
  }
  if ([31201, 31202, 31203, 31204].includes(error?.code)) {
    return 'Twilio could not authorize browser calling. Ask your Onyx administrator to check the Voice setup.';
  }
  const message = connected ? 'The connection dropped. You can call the lead again.'
    : 'Twilio could not connect the call. Try again.';
  return Number.isInteger(error?.code) ? `${message} (Twilio ${error.code})` : message;
}

export function dialProspect({ leadId, expectedPhone, workspace, onState }) {
  const controller = new AbortController();
  let device;
  let call;
  let startedAt;
  let grantId;
  let attempted = false;
  let ended = false;

  function finish(message) {
    if (ended) return;
    ended = true;
    controller.abort();
    queueMicrotask(() => device?.destroy());
    const durationSeconds = startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0;
    onState({ phase: 'ended', durationSeconds, attempted, message, grantId });
  }

  function handleVoiceError(error) {
    finish(voiceErrorMessage(error, Boolean(startedAt)));
  }

  (async () => {
    try {
      const [Device, session] = await Promise.all([
        loadVoiceSdk(),
        request('voice-session', { workspace, body: { leadId, expectedPhone }, signal: controller.signal }),
      ]);
      if (ended) return;
      if (!Device.isSupported) throw new Error('This browser does not support VoIP calling.');
      device = new Device(session.token, { closeProtection: true, enableImprovedSignalingErrorPrecision: true });
      device.on('error', handleVoiceError);
      grantId = session.grantId;
      call = await device.connect({ params: { GrantId: grantId } });
      if (ended) return;
      function ringing() {
        if (ended) return;
        attempted = true;
        onState({ phase: 'ringing' });
      }
      function connected() {
        if (ended) return;
        attempted = true;
        startedAt ||= Date.now();
        onState({ phase: 'connected', startedAt });
      }
      call.on('ringing', ringing);
      call.on('accept', connected);
      call.on('reconnecting', () => { if (!ended) onState({ phase: 'reconnecting' }); });
      call.on('reconnected', connected);
      call.on('disconnect', () => finish(startedAt ? 'Call ended.' : 'Call ended before connecting.'));
      call.on('cancel', () => finish('Call canceled.'));
      call.on('reject', () => finish('Call was declined.'));
      call.on('error', handleVoiceError);
      if (call.status() === 'ringing') ringing();
      if (call.status() === 'open') connected();
      if (call.status() === 'closed') finish('Call ended before connecting.');
    } catch (error) {
      if (device) handleVoiceError(error);
      else finish(error.message);
    }
  })();

  return {
    toggleMute() {
      if (ended || call?.status() !== 'open') return;
      call.mute(!call.isMuted());
      return call.isMuted();
    },
    trainingRecording(action, consentConfirmed) {
      if (ended || !grantId || !startedAt) throw new Error('Connect the call before using training recording.');
      return request('call-recording', { workspace, body: { grantId, action, consentConfirmed } });
    },
    hangUp() {
      finish(startedAt ? 'Call ended.' : 'Call canceled.');
    },
    dispose() {
      ended = true;
      controller.abort();
      device?.destroy();
    },
  };
}

export async function wasVoiceCallAttempted(grantId) {
  const result = await request(`voice-session?grantId=${encodeURIComponent(grantId)}`, { signal: AbortSignal.timeout(5000) });
  return result.attempted === true;
}

export function mountTrainingRecording(container, voice) {
  container.innerHTML = `
    <label><input type="checkbox"> The prospect agreed to recording for training.</label>
    <button type="button" disabled>Start recording</button>
    <p role="status"></p>`;
  const confirmation = container.querySelector('label');
  const consent = confirmation.querySelector('input');
  const action = container.querySelector('button');
  const notice = container.querySelector('p');
  let recording = false;

  consent.onchange = () => { action.disabled = !consent.checked; };
  action.onclick = async () => {
    if (action.disabled) return;
    action.disabled = true;
    consent.disabled = true;
    const command = recording ? 'stop' : 'start';
    try {
      const { status } = await voice.trainingRecording(command, consent.checked);
      if (status === 'failed' || status === 'absent') {
        notice.textContent = 'Twilio could not create a recording.';
        return;
      }
      if (status === 'stopped' || status === 'completed') {
        notice.textContent = 'Recording ended. It will appear in the training library when ready.';
        confirmation.hidden = true;
        action.hidden = true;
        return;
      }
      recording = true;
      confirmation.hidden = true;
      action.textContent = 'Stop recording';
      notice.textContent = status === 'in-progress' ? 'Recording for training'
        : 'Recording status is pending. End the call if recording needs to stop now.';
      action.disabled = false;
    } catch (error) {
      notice.textContent = error.message;
      action.disabled = false;
      if (command === 'start') consent.disabled = false;
    }
  };
  return () => container.replaceChildren();
}

const textStatuses = {
  submitting: 'Submitting',
  'submission-unknown': 'Submission could not be confirmed',
  accepted: 'Accepted by Twilio',
  queued: 'Queued',
  sending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  undelivered: 'Undelivered',
  failed: 'Failed',
  canceled: 'Canceled',
};

function textStatus(message) {
  if (String(message.error_code) === '21610') return 'Blocked because the recipient opted out';
  if (String(message.error_code) === '30034') return 'Blocked because the US sender registration is incomplete';
  const status = textStatuses[message.status] || 'Pending';
  return message.error_code ? `${status} (Twilio ${message.error_code})` : status;
}

export function mountTextComposer(container, { resolveLeadId, workspace }) {
  container.innerHTML = `
    <button type="button" class="onyx-text-button">Text lead</button>
    <dialog class="onyx-text-dialog" aria-label="Text prospect">
      <header><h3>Text prospect</h3><button type="button" data-close aria-label="Close text composer">×</button></header>
      <p data-recipient></p>
      <form>
        <label>Message<textarea name="text" rows="4" maxlength="1500" required></textarea></label>
        <label>Written consent record<input name="reference" maxlength="500" placeholder="For example, opt-in form and date" required></label>
        <label class="onyx-text-checkbox"><input type="checkbox" name="consent" required> The prospect gave written consent to receive this text at this number.</label>
        <p>The message includes the business name and a STOP opt-out.</p>
        <button type="submit">Send text</button>
      </form>
      <p role="status"></p>
      <section aria-label="Text history">
        <header><h4>Text history</h4><button type="button" data-refresh>Refresh</button></header>
        <ul></ul>
      </section>
    </dialog>`;
  const open = container.querySelector('.onyx-text-button');
  const dialog = container.querySelector('dialog');
  const form = dialog.querySelector('form');
  const list = dialog.querySelector('ul');
  const recipient = dialog.querySelector('[data-recipient]');
  const status = dialog.querySelector('[role="status"]');
  const send = form.querySelector('[type="submit"]');
  const close = dialog.querySelector('[data-close]');
  const refresh = dialog.querySelector('[data-refresh]');
  const controller = new AbortController();
  let leadId;
  let expectedPhone;
  let pending;
  let historyRequest = 0;

  function renderHistory(messages) {
    list.replaceChildren();
    for (const message of messages) {
      const item = document.createElement('li');
      const summary = document.createElement('small');
      summary.textContent = `${textStatus(message)} · ${new Date(message.created_at).toLocaleString()}`;
      const body = document.createElement('p');
      body.textContent = message.body;
      item.append(summary, body);
      list.append(item);
    }
    if (!messages.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No texts sent.';
      list.append(empty);
    }
  }

  async function loadHistory() {
    const attempt = ++historyRequest;
    try {
      const data = await request(`texts?leadId=${encodeURIComponent(leadId)}`, { workspace, signal: controller.signal });
      if (attempt !== historyRequest) return;
      if (expectedPhone !== data.recipient) {
        form.elements.consent.checked = false;
        expectedPhone = data.recipient;
        pending = null;
      }
      recipient.textContent = expectedPhone ? `To ${expectedPhone}` : 'No valid text number.';
      renderHistory(data.messages);
    } catch (error) {
      if (attempt === historyRequest && !controller.signal.aborted) {
        list.textContent = '';
        const item = document.createElement('li');
        item.textContent = error.message;
        list.append(item);
      }
    }
  }

  dialog.addEventListener('cancel', (event) => {
    if (close.disabled) event.preventDefault();
  });
  close.onclick = () => dialog.close();
  refresh.onclick = async () => {
    refresh.disabled = true;
    await loadHistory();
    refresh.disabled = false;
    if (!close.disabled) send.disabled = !expectedPhone;
  };
  open.onclick = async () => {
    open.disabled = true;
    send.disabled = true;
    refresh.disabled = true;
    recipient.textContent = 'Loading recipient…';
    status.textContent = '';
    dialog.showModal();
    try {
      leadId = await resolveLeadId();
      if (controller.signal.aborted) return;
      await refresh.onclick();
    } catch (error) {
      if (!controller.signal.aborted) {
        recipient.textContent = '';
        status.textContent = error.message;
      }
    } finally {
      open.disabled = false;
    }
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (send.disabled || !leadId || !expectedPhone) return;
    const data = new FormData(form);
    const text = data.get('text').trim();
    const consentReference = data.get('reference').trim();
    const signature = JSON.stringify([text, consentReference, expectedPhone]);
    if (pending?.signature !== signature) pending = { signature, id: crypto.randomUUID() };
    send.disabled = true;
    close.disabled = true;
    refresh.disabled = true;
    status.textContent = 'Submitting text…';
    try {
      const { message } = await request('texts', {
        workspace, signal: controller.signal,
        body: { leadId, expectedPhone, id: pending.id, text, consentReference, consentConfirmed: data.has('consent') },
      });
      form.reset();
      pending = null;
      status.textContent = textStatus(message);
      await loadHistory();
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    } finally {
      send.disabled = !expectedPhone;
      close.disabled = false;
      refresh.disabled = false;
    }
  };

  return () => {
    controller.abort();
    container.replaceChildren();
  };
}
