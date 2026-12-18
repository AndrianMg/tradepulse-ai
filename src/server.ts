import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import dotenv from 'dotenv';
import {
  VapiEndOfCallPayloadSchema,
  RetellCallEndedPayloadSchema,
  NormalizedTriageResult,
  getStructuredOutputResult,
} from './types/vapi';
import { validateRomfordPostcode } from './utils/postcode';
import { getCallerWords } from './utils/transcript';
import { smsService, buildLocationLabel } from './services/sms';
import { databaseService } from './services/supabase';

dotenv.config();

const app: FastifyInstance = Fastify({
  logger: {
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  },
});

// Enable CORS
app.register(cors, { origin: true });

// Health check endpoint
app.get('/health', async () => {
  return {
    status: 'ok',
    service: 'TradePulse AI Webhook Ingestion',
    timestamp: new Date().toISOString(),
    region: 'Romford (RM1-RM7)',
  };
});

// Webhook GET verification (some providers send a GET ping upon URL registration)
app.get('/api/vapi/webhook', async () => {
  return { status: 'ready', endpoint: 'TradePulse AI Vapi/Retell Webhook' };
});
// Words that suggest an emergency, used only when the agent did not capture the emergency flag
// (for example, the caller hung up or the line dropped). Leaning towards EMERGENCY is deliberate:
// a false alarm costs a phone call, a missed emergency costs a flooded house.
const EMERGENCY_HINTS =
  /\b(emergency|urgent|burst|flood(?:ing|ed)?|leak(?:ing)?|gas (?:leak|smell)|smell (?:of )?gas|water (?:coming|pouring) through|no heat(?:ing)?|sparking)\b/i;

function resolveEmergency(flag: unknown, ...context: (string | undefined)[]): boolean {
  if (flag !== undefined && flag !== null && flag !== '') {
    return flag === true || flag === 'true' || flag === 'yes';
  }
  return EMERGENCY_HINTS.test(context.filter(Boolean).join(' '));
}

// Guesses the postcode from the caller's own words. Free speech with no recognisable
// postcode or Romford area name counts as "not captured", never as a made-up postcode.
function postcodeFromCallerWords(callerWords: string | null) {
  const result = validateRomfordPostcode(callerWords || '');
  return result.outwardCode ? result : validateRomfordPostcode('');
}

const HUNG_UP_SUMMARY = 'Caller hung up before giving details';
/**
 * Normalizes incoming payload from Vapi or Retell into a clean internal triage structure
 */
function extractTriageData(body: any): NormalizedTriageResult | null {
  // 1. Try Vapi End-of-Call Payload
  const vapiParse = VapiEndOfCallPayloadSchema.safeParse(body);
  if (vapiParse.success) {
    const { call, analysis, transcript, artifact } = vapiParse.data.message;
    // Newer Vapi accounts send "Structured Outputs" (artifact.structuredOutputs);
    // older ones send "Structured Data" (analysis.structuredData). Use both, newer first.
    const structured = {
      ...(analysis?.structuredData || {}),
      ...getStructuredOutputResult(artifact?.structuredOutputs, 'lead_details'),
    };

    const callerPhone =
      structured.caller_phone ||
      call.customer?.number ||
      '';

    const callerName =
      structured.caller_name ||
      call.customer?.name ||
      'Caller (Name uncaptured)';

    // Fallbacks read only the caller's words: Debbie's greeting says "Romford Emergency Plumbing"
    const callerWords = getCallerWords(transcript);
    const callerSaidNothing = callerWords === '';

    const isEmergency = resolveEmergency(structured.emergency, callerWords || undefined);

    // If the caller never spoke, any extracted issue was invented, so say what happened instead
    const issueDescription = callerSaidNothing
      ? HUNG_UP_SUMMARY
      : structured.issue_description ||
        analysis?.summary ||
        (callerWords ? `Caller said: "${callerWords.slice(0, 150)}"` : 'Incomplete transcript - please review recording');

    const postcodeResult = structured.postcode
      ? validateRomfordPostcode(structured.postcode)
      : postcodeFromCallerWords(callerWords);

    return {
      callId: call.id,
      assistantId: call.assistantId || '',
      callerPhone,
      callerName,
      emergency: isEmergency,
      issueDescription,
      rawPostcode: structured.postcode || '',
      validatedPostcode: postcodeResult.normalizedPostcode,
      isInCoverage: postcodeResult.isInCoverage,
      durationSeconds: call.durationSeconds || 0,
      recordingUrl: call.recordingUrl || null,
      transcript: transcript || '',
      // Nothing to act on: the caller said nothing and there is no number or name
      isEmptyCall: callerSaidNothing && !callerPhone && !structured.caller_name,
      rawPayload: body,
    };
  }

  // 2. Try Retell AI Payload
  const retellParse = RetellCallEndedPayloadSchema.safeParse(body);
  if (retellParse.success) {
    const { call } = retellParse.data;
    const custom = call.call_analysis?.custom_analysis_data || {};

    const callerPhone = custom.caller_phone || call.from_number || '';
    const callerName = custom.caller_name || 'Caller (Name uncaptured)';
    const callerWords = getCallerWords(call.transcript);
    const callerSaidNothing = callerWords === '';

    const isEmergency = resolveEmergency(custom.emergency, callerWords || undefined);
    const issueDescription = callerSaidNothing
      ? HUNG_UP_SUMMARY
      : custom.issue_description ||
        call.call_analysis?.call_summary ||
        'Incomplete transcript - please review recording';

    const postcodeResult = custom.postcode
      ? validateRomfordPostcode(custom.postcode)
      : postcodeFromCallerWords(callerWords);

    return {
      callId: call.call_id,
      assistantId: call.agent_id || '',
      callerPhone,
      callerName,
      emergency: isEmergency,
      issueDescription,
      rawPostcode: custom.postcode || '',
      validatedPostcode: postcodeResult.normalizedPostcode,
      isInCoverage: postcodeResult.isInCoverage,
      durationSeconds: Math.round((call.duration_ms || 0) / 1000),
      recordingUrl: call.recording_url || null,
      transcript: call.transcript || '',
      isEmptyCall: callerSaidNothing && !callerPhone && !custom.caller_name,
      rawPayload: body,
    };
  }

  // 3. Fallback Generic Payload Handler (lenient extraction for mock or alternative webhooks)
  if (body && typeof body === 'object') {
    const callId = body.callId || body.id || body.call_id || `manual_${Date.now()}`;
    const callerPhone = body.caller_phone || body.callerPhone || body.phone || body.from || '';
    const callerName = body.caller_name || body.callerName || body.name || 'Caller (Name uncaptured)';
    const emergency = body.emergency === true || body.emergency === 'true' || false;
    const issueDescription = body.issue_description || body.issue || body.summary || 'Trade assistance requested';
    const rawPostcode = body.postcode || body.location || '';
    const postcodeResult = validateRomfordPostcode(rawPostcode);

    return {
      callId,
      assistantId: body.assistantId || body.assistant_id || '',
      callerPhone,
      callerName,
      emergency,
      issueDescription,
      rawPostcode,
      validatedPostcode: postcodeResult.normalizedPostcode,
      isInCoverage: postcodeResult.isInCoverage,
      durationSeconds: body.durationSeconds || body.duration || 0,
      recordingUrl: body.recordingUrl || body.recording_url || null,
      transcript: body.transcript || '',
      isEmptyCall: false,
      rawPayload: body,
    };
  }

  return null;
}

/**
 * Main Webhook Handler: POST /api/vapi/webhook
 */
app.post('/api/vapi/webhook', async (request: FastifyRequest, reply: FastifyReply) => {
  const startTime = Date.now();
  const rawBody = request.body;

  // Optional Shared Secret Validation
  const sharedSecret = process.env.WEBHOOK_SHARED_SECRET;
  if (sharedSecret) {
    const authHeader = (request.headers['x-vapi-secret'] || request.headers['authorization']) as string;
    if (authHeader !== sharedSecret && authHeader !== `Bearer ${sharedSecret}`) {
      app.log.warn('Unauthorized webhook request received');
      return reply.status(401).send({ error: 'Unauthorized: Invalid secret header' });
    }
  }

   // Vapi sends several message types to the server URL (status-update, transcript, hang...).
  // Only the end-of-call report describes a finished call, so acknowledge the rest and stop.
  // Returning 200 stops Vapi from retrying them.
  const vapiMessageType = (rawBody as any)?.message?.type;
  if (vapiMessageType && vapiMessageType !== 'end-of-call-report') {
    return reply.status(200).send({
      status: 'ignored',
      reason: `Unhandled Vapi message type: ${vapiMessageType}`,
    });
  }

  // Extract structured triage fields
  const triage = extractTriageData(rawBody);

  if (!triage) {
    app.log.error('Failed to parse or normalize voice agent webhook payload');
    return reply.status(400).send({
      error: 'Invalid payload structure',
      details: 'Unable to extract callId or caller metadata from payload',
    });
  }

  app.log.info({
    event: 'voice_call_received',
    callId: triage.callId,
    emergency: triage.emergency,
    postcode: triage.validatedPostcode,
    inCoverage: triage.isInCoverage,
  });

  // STEP 1: Idempotency Check
  const alreadyProcessed = await databaseService.isCallProcessed(triage.callId);
  if (alreadyProcessed) {
    app.log.info(`Idempotent skip: Call ID ${triage.callId} has already been alerted and saved.`);
    return reply.status(200).send({
      status: 'success',
      action: 'ignored_duplicate',
      callId: triage.callId,
      message: 'Webhook previously processed and recorded.',
    });
  }

  // STEP 2: Lookup Contractor profile
  const contractor = await databaseService.getContractor(triage.assistantId);
  if (!contractor) {
    app.log.error(`No contractor found for assistant ID: ${triage.assistantId}`);
    return reply.status(404).send({ error: 'Contractor record not found' });
  }

  // STEP 3: Skip empty calls. The caller said nothing and left no number, so there is
  // nobody to call back. Keep the call log for the record, but don't text the contractor.
  if (triage.isEmptyCall) {
    await databaseService.saveCallLog({
      contractorId: contractor.id,
      callId: triage.callId,
      durationSeconds: triage.durationSeconds,
      recordingUrl: triage.recordingUrl,
      transcript: triage.transcript,
      rawPayload: triage.rawPayload,
      callStatus: 'empty',
    });
    app.log.info(`Empty call ${triage.callId}: no caller words and no number, SMS skipped`);
    return reply.status(200).send({
      status: 'ignored',
      reason: 'Empty call: the caller said nothing and left no number',
      callId: triage.callId,
    });
  }

  // STEP 4: Dispatch Instant SMS Alert via Twilio
  const locationLabel = buildLocationLabel(triage.validatedPostcode, triage.isInCoverage);

  const smsResult = await smsService.sendContractorAlert({
    contractorPhone: contractor.notification_phone,
    twilioPhone: contractor.twilio_phone_number,
    isEmergency: triage.emergency,
    callerName: triage.callerName,
    callerPhone: triage.callerPhone,
    issueSummary: triage.issueDescription,
    postcode: locationLabel,
  });

  // STEP 5: Store Lead Record in Supabase
  const leadResult = await databaseService.createLead({
    contractorId: contractor.id,
    callId: triage.callId,
    callerName: triage.callerName,
    callerPhone: triage.callerPhone,
    emergency: triage.emergency,
    issueDescription: triage.issueDescription,
    postcode: triage.validatedPostcode || triage.rawPostcode,
    isInCoverage: triage.isInCoverage,
    smsSid: smsResult.sid,
  });

  // STEP 6: Store Call Logs & GDPR Retention Telemetry
  await databaseService.saveCallLog({
    contractorId: contractor.id,
    callId: triage.callId,
    durationSeconds: triage.durationSeconds,
    recordingUrl: triage.recordingUrl,
    transcript: triage.transcript,
    rawPayload: triage.rawPayload,
    callStatus: 'completed',
  });

  const durationMs = Date.now() - startTime;
  app.log.info(`Triage handled successfully in ${durationMs}ms for call ${triage.callId}`);

  return reply.status(200).send({
    status: 'success',
    callId: triage.callId,
    emergency: triage.emergency,
    postcode: triage.validatedPostcode,
    inCoverage: triage.isInCoverage,
    smsDispatched: smsResult.success,
    smsSid: smsResult.sid,
    leadId: leadResult.leadId,
    processingTimeMs: durationMs,
  });
});

/**
 * Start the Fastify Server
 */
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';

export async function startServer() {
  try {
    await app.listen({ port: PORT, host: HOST });
    console.log(`🚀 TradePulse AI Webhook Server listening on http://${HOST}:${PORT}`);
    console.log(`📡 Webhook Endpoint: http://${HOST}:${PORT}/api/vapi/webhook`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

// Auto-start server when run directly
if (require.main === module) {
  startServer();
}

export default app;
