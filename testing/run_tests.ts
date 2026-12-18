import assert from 'node:assert/strict';
import app from '../src/server';
import { validateRomfordPostcode } from '../src/utils/postcode';
import { buildAlertMessageBody, buildLocationLabel, formatE164UK, resolveSenderId } from '../src/services/sms';
import { getStructuredOutputResult } from '../src/types/vapi';
import mockPayloads from './mock_payloads.json';

async function runTestSuite() {
  console.log('======================================================================');
  console.log('🧪 TradePulse AI Test Suite - Romford (RM1-RM7) Voice Triage Backend');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;

  function test(name: string, fn: () => void | Promise<void>) {
    try {
      fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      failed++;
    }
  }

  async function asyncTest(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err: any) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     Error: ${err.message}`);
      failed++;
    }
  }

  // --- UNIT TESTS: POSTCODE VALIDATION ---
  console.log('📦 1. Testing Romford Postcode Validation (RM1-RM7)...');

  test('Validates full Romford postcode (RM1 4AU)', () => {
    const res = validateRomfordPostcode('RM1 4AU');
    assert.equal(res.isInCoverage, true);
    assert.equal(res.outwardCode, 'RM1');
    assert.equal(res.normalizedPostcode, 'RM1 4AU');
  });

  test('Validates outward district only (RM5)', () => {
    const res = validateRomfordPostcode('RM5');
    assert.equal(res.isInCoverage, true);
    assert.equal(res.outwardCode, 'RM5');
  });

  test('Normalizes speech quirks ("are em 3" / "R M 7")', () => {
    const res1 = validateRomfordPostcode('are em 3');
    assert.equal(res1.isInCoverage, true);
    assert.equal(res1.outwardCode, 'RM3');

    const res2 = validateRomfordPostcode('R M 7');
    assert.equal(res2.isInCoverage, true);
    assert.equal(res2.outwardCode, 'RM7');
  });

  test('Resolves locality name fallbacks ("Harold Wood", "Collier Row")', () => {
    const res1 = validateRomfordPostcode('Living near Harold Wood station');
    assert.equal(res1.isInCoverage, true);
    assert.equal(res1.outwardCode, 'RM3');

    const res2 = validateRomfordPostcode('House in Collier Row');
    assert.equal(res2.isInCoverage, true);
    assert.equal(res2.outwardCode, 'RM5');
  });

  test('Flags out-of-coverage postcodes (IG11, E17, CM14)', () => {
    const res1 = validateRomfordPostcode('IG11 8TN');
    assert.equal(res1.isInCoverage, false);
    assert.equal(res1.outwardCode, 'IG11');

    const res2 = validateRomfordPostcode('E17 3AA');
    assert.equal(res2.isInCoverage, false);

    const res3 = validateRomfordPostcode('CM14 4AB');
    assert.equal(res3.isInCoverage, false);
  });

  // --- UNIT TESTS: SMS MESSAGE FORMATTING ---
  console.log('\n📲 2. Testing Contractor SMS Alert Formatting...');

  test('Formats emergency alert with clickable tel link and required schema', () => {
    const msg = buildAlertMessageBody({
      isEmergency: true,
      callerName: 'David Miller',
      callerPhone: '07700900123',
      issueSummary: 'Burst main pipe under kitchen sink flooding floor',
      postcode: 'RM1 4AU',
    });

    assert.ok(msg.startsWith('🚨 TradePulse Alert: [EMERGENCY] from David Miller (+447700900123).'));
    assert.ok(msg.includes('Issue: Burst main pipe under kitchen sink flooding floor.'));
    assert.ok(msg.includes('Location: RM1 4AU.'));
    assert.ok(msg.endsWith('Tap to call back: tel:+447700900123'));
  });

  test('Formats standard alert for routine work', () => {
    const msg = buildAlertMessageBody({
      isEmergency: false,
      callerName: 'Sarah Jenkins',
      callerPhone: '+447700900456',
      issueSummary: 'Boiler annual service',
      postcode: 'RM5 2TX',
    });

    assert.ok(msg.includes('[STANDARD]'));
    assert.ok(msg.includes('Location: RM5 2TX.'));
  });
  test('Does not double the full stop after the issue summary', () => {
    const body = buildAlertMessageBody({
      isEmergency: false,
      callerName: 'Test Caller',
      callerPhone: '+447700900111',
      issueSummary: 'Leaking pipe in Harold Wood.',
      postcode: 'RM3',
    });
    assert.ok(body.includes('Issue: Leaking pipe in Harold Wood. Location:'));
    assert.ok(!body.includes('..'));
  });
  test('Keeps an alphanumeric sender ID as it is', () => {
    assert.equal(resolveSenderId('TradePulse'), 'TradePulse');
    assert.equal(resolveSenderId(' TradePulse '), 'TradePulse');
    assert.equal(resolveSenderId('07700900500'), '+447700900500');
  });
  test('Normalizes UK phone numbers to E.164 (+44)', () => {
    assert.equal(formatE164UK('07700900500'), '+447700900500');
    assert.equal(formatE164UK('+447700900500'), '+447700900500');
    assert.equal(formatE164UK('01708123456'), '+441708123456');
  });
  test('Says clearly when no callback number was captured', () => {
    const msg = buildAlertMessageBody({
      isEmergency: true,
      callerName: 'Caller (Name uncaptured)',
      callerPhone: '',
      issueSummary: 'Water is pouring from the ceiling',
      postcode: 'Postcode not captured',
    });
    assert.ok(msg.includes('from Caller (Name uncaptured) (no number).'));
    assert.ok(msg.endsWith('No number captured - check the call log'));
    assert.ok(!msg.includes('tel:'));
  });
  test('Labels a missing postcode clearly instead of NON-COVERAGE', () => {
    assert.equal(buildLocationLabel('UNSPECIFIED', false), 'Postcode not captured');
    assert.equal(buildLocationLabel('', false), 'Postcode not captured');
    assert.equal(buildLocationLabel('SW1A 1AA', false), 'SW1A 1AA (NON-COVERAGE)');
    assert.equal(buildLocationLabel('RM3 7XY', true), 'RM3 7XY');
  });

  // --- INTEGRATION TESTS: FASTIFY WEBHOOK ENDPOINT ---
  console.log('\n🌐 3. Testing Webhook Endpoint (POST /api/vapi/webhook)...');

  await asyncTest('Processes Emergency Call (RM1 4AU) and triggers dispatch', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: mockPayloads.emergency_rm1,
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'success');
    assert.equal(body.emergency, true);
    assert.equal(body.postcode, 'RM1 4AU');
    assert.equal(body.inCoverage, true);
    assert.equal(body.smsDispatched, true);
  });

  await asyncTest('Enforces Webhook Idempotency on repeated delivery', async () => {
    // Inject the exact same emergency payload a second time
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: mockPayloads.emergency_rm1,
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.action, 'ignored_duplicate');
    assert.equal(body.callId, 'call_vapi_romford_emergency_001');
  });

  await asyncTest('Processes Standard Call (RM5 2TX)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: mockPayloads.standard_rm5,
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.emergency, false);
    assert.equal(body.postcode, 'RM5 2TX');
    assert.equal(body.inCoverage, true);
  });

  await asyncTest('Identifies Out-of-Area Call (IG11 8TN) and tags non-coverage', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: mockPayloads.out_of_area_ig11,
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.inCoverage, false);
    assert.ok(body.postcode.includes('IG11'));
  });

  await asyncTest('Handles Incomplete / Dropped Call Fallback gracefully', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: mockPayloads.incomplete_transcript_fallback,
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'success');
    // Harold Wood was in the transcript, so it captures RM3
    assert.equal(body.postcode, 'RM3');
    // Caller said "emergency" before the line dropped, so it must not be downgraded
    assert.equal(body.emergency, true);
    assert.equal(body.inCoverage, true);
    assert.equal(body.smsDispatched, true);
  });
  test('Finds a Vapi structured output by name', () => {
    const outputs = {
      'so-a1': { name: 'call_summary', result: 'Something else' },
      'so-b2': { name: 'lead_details', result: { caller_name: 'Priya Shah' } },
    };
    assert.deepEqual(getStructuredOutputResult(outputs, 'lead_details'), { caller_name: 'Priya Shah' });
    assert.deepEqual(getStructuredOutputResult(outputs, 'missing'), {});
    assert.deepEqual(getStructuredOutputResult(undefined, 'lead_details'), {});
  });

  await asyncTest('Reads caller details from Vapi Structured Outputs', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: {
        message: {
          type: 'end-of-call-report',
          call: { id: 'call_vapi_structured_006', assistantId: 'asst_vapi_romford_001' },
          analysis: {},
          transcript: 'AI: Is this an emergency? User: No, just an annual boiler service please.',
          artifact: {
            structuredOutputs: {
              'so-001': {
                name: 'lead_details',
                result: {
                  caller_name: 'Priya Shah',
                  caller_phone: '07700900222',
                  emergency: false,
                  issue_description: 'Annual boiler service',
                  postcode: 'RM2 5AB',
                },
              },
            },
          },
        },
      },
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'success');
    // The explicit flag wins, even though the transcript contains the word "emergency"
    assert.equal(body.emergency, false);
    assert.equal(body.postcode, 'RM2 5AB');
    assert.equal(body.inCoverage, true);
  });

  await asyncTest('Ignores Vapi messages that are not end-of-call reports', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: {
        message: {
          type: 'status-update',
          status: 'in-progress',
          call: { id: 'call_vapi_status_005', assistantId: 'asst_vapi_romford_001' },
        },
      },
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'ignored');
    assert.equal(body.smsDispatched, undefined);
  });
  // Debbie's greeting names the business: "Romford Emergency Plumbing". The fallbacks must
  // only read what the caller said, or every call becomes RM1 and an emergency.
  const GREETING =
    "AI: Hello, thanks for calling Romford Emergency Plumbing and Heating. I'm Debbie, the AI assistant taking calls for the team. How can I help you today?";

  await asyncTest('Does not take the postcode from Debbie\'s greeting', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: {
        message: {
          type: 'end-of-call-report',
          call: { id: 'call_vapi_greeting_007', assistantId: 'asst_vapi_romford_001' },
          analysis: {},
          transcript: `${GREETING}\nUser: Water's pouring through my ceiling!`,
          artifact: {
            structuredOutputs: {
              'so-001': {
                name: 'lead_details',
                result: {
                  caller_name: '',
                  caller_phone: '',
                  emergency: true,
                  issue_description: 'Water is pouring from the ceiling',
                  postcode: '',
                },
              },
            },
          },
        },
      },
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'success');
    assert.equal(body.emergency, true);
    // The caller never gave a postcode: "Romford" in the greeting must not become RM1
    assert.equal(body.postcode, 'UNSPECIFIED');
    assert.equal(body.inCoverage, false);
  });

  await asyncTest('Emergency fallback ignores the word "Emergency" in Debbie\'s greeting', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: {
        message: {
          type: 'end-of-call-report',
          call: {
            id: 'call_vapi_greeting_008',
            assistantId: 'asst_vapi_romford_001',
            customer: { number: '+447700900444' },
          },
          analysis: {},
          transcript: `${GREETING}\nUser: Hi, I'd like a quote for a new bathroom please.`,
        },
      },
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'success');
    // No emergency flag was captured and the caller described routine work
    assert.equal(body.emergency, false);
    assert.equal(body.postcode, 'UNSPECIFIED');
  });

  await asyncTest('Does not send an SMS for an empty call', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: {
        message: {
          type: 'end-of-call-report',
          call: { id: 'call_vapi_empty_009', assistantId: 'asst_vapi_romford_001' },
          analysis: {},
          transcript: GREETING,
          artifact: {
            structuredOutputs: {
              'so-001': {
                name: 'lead_details',
                // The extractor can still invent a placeholder when nobody spoke
                result: { caller_name: '', caller_phone: '', emergency: false, issue_description: 'No issue provided', postcode: '' },
              },
            },
          },
        },
      },
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    assert.equal(body.status, 'ignored');
    assert.equal(body.smsDispatched, undefined);
  });

  await asyncTest('Still alerts when a silent caller left a caller ID', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vapi/webhook',
      payload: {
        message: {
          type: 'end-of-call-report',
          call: {
            id: 'call_vapi_silent_caller_010',
            assistantId: 'asst_vapi_romford_001',
            customer: { number: '+447700900555' },
          },
          analysis: {},
          transcript: GREETING,
        },
      },
    });

    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.payload);
    // A missed caller with a number is still a lead worth calling back
    assert.equal(body.status, 'success');
    assert.equal(body.smsDispatched, true);
    assert.equal(body.emergency, false);
    assert.equal(body.postcode, 'UNSPECIFIED');
  });
  console.log('\n======================================================================');
  console.log(`🏁 Test Results: ${passed} passed, ${failed} failed`);
  console.log('======================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
