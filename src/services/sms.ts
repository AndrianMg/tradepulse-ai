import twilio from 'twilio';

export interface DispatchSmsParams {
  contractorPhone: string;
  twilioPhone: string;
  isEmergency: boolean;
  callerName: string;
  callerPhone: string;
  issueSummary: string;
  postcode: string;
}

export interface SmsDispatchResult {
  success: boolean;
  sid?: string;
  messageBody: string;
  error?: string;
}

/**
 * Normalizes phone numbers to standard E.164 UK format (+44...)
 */
export function formatE164UK(phone: string): string {
  if (!phone) return '';
  let cleaned = phone.replace(/[^0-9+]/g, '');

  // If starts with 07 or 01, replace leading 0 with +44
  if (cleaned.startsWith('0')) {
    cleaned = '+44' + cleaned.substring(1);
  } else if (!cleaned.startsWith('+')) {
    cleaned = '+' + cleaned;
  }

  return cleaned;
}
/**
 * Returns the SMS sender: an alphanumeric sender ID (e.g. "TradePulse") is kept as it is,
 * anything else is treated as a phone number and normalised to E.164.
 */
export function resolveSenderId(sender: string): string {
  const trimmed = (sender || '').trim();
  if (/[A-Za-z]/.test(trimmed)) return trimmed;
  return formatE164UK(trimmed);
}
/**
 * Formats the TradePulse alert message according to the strict specification:
 * "🚨 TradePulse Alert: [EMERGENCY/STANDARD] from [Name] ([Phone]). Issue: [Summary]. Location: [Postcode]. Tap to call back: [tel link]"
 * Without a number it says "(no number)" and ends "No number captured - check the call log".
 */
export function buildAlertMessageBody(params: {
  isEmergency: boolean;
  callerName: string;
  callerPhone: string;
  issueSummary: string;
  postcode: string;
}): string {
  const alertLevel = params.isEmergency ? 'EMERGENCY' : 'STANDARD';
  const name = params.callerName.trim() || 'Caller';
  const rawPhone = params.callerPhone.trim();
  const e164Phone = formatE164UK(rawPhone);
    // Strip trailing punctuation: the template adds its own full stop after the summary
  const summary = (params.issueSummary.trim() || 'Urgent callback requested').replace(/[.!?\s]+$/, '');
  const location = params.postcode.trim() || 'Postcode not captured';

  // Clickable tel link, or a clear note when no number was captured (e.g. a web test call)
  const displayPhone = e164Phone || rawPhone;
  const callBack = displayPhone
    ? `Tap to call back: tel:${displayPhone}`
    : 'No number captured - check the call log';

  return `🚨 TradePulse Alert: [${alertLevel}] from ${name} (${displayPhone || 'no number'}). Issue: ${summary}. Location: ${location}. ${callBack}`;
}

/**
 * The "Location" part of the alert: the postcode, tagged NON-COVERAGE when it is outside
 * RM1-RM7, or "Postcode not captured" when the caller never gave one.
 */
export function buildLocationLabel(validatedPostcode: string | null | undefined, isInCoverage: boolean): string {
  const postcode = (validatedPostcode || '').trim();
  if (!postcode || postcode === 'UNSPECIFIED') return 'Postcode not captured';
  return isInCoverage ? postcode : `${postcode} (NON-COVERAGE)`;
}

export class SmsService {
  private client: twilio.Twilio | null = null;
  private accountSid: string;
  private authToken: string;
  private defaultTwilioPhone: string;

  constructor() {
    this.accountSid = process.env.TWILIO_ACCOUNT_SID || '';
    this.authToken = process.env.TWILIO_AUTH_TOKEN || '';
    this.defaultTwilioPhone = process.env.TWILIO_PHONE_NUMBER || '';

    // Initialize Twilio client if credentials are configured
    if (this.accountSid && this.accountSid.startsWith('AC') && this.authToken) {
      try {
        this.client = twilio(this.accountSid, this.authToken);
      } catch (err) {
        console.warn('⚠️ Twilio client initialization failed. Operating in mock/dry-run mode.');
      }
    } else {
      console.warn('⚠️ TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN not set. Running in dry-run simulation mode.');
    }
  }

  /**
   * Dispatches instant SMS to contractor mobile
   */
  async sendContractorAlert(params: DispatchSmsParams): Promise<SmsDispatchResult> {
    const messageBody = buildAlertMessageBody({
      isEmergency: params.isEmergency,
      callerName: params.callerName,
      callerPhone: params.callerPhone,
      issueSummary: params.issueSummary,
      postcode: params.postcode,
    });

    const toPhone = formatE164UK(params.contractorPhone);
    const fromPhone = resolveSenderId(params.twilioPhone || this.defaultTwilioPhone);

    // If client is in mock / dry-run mode (local testing without live Twilio account)
    if (!this.client || this.accountSid.includes('XXXXX')) {
      console.log(`[DRY-RUN SMS DISPATCH]`);
      console.log(`  To: ${toPhone}`);
      console.log(`  From: ${fromPhone}`);
      console.log(`  Body: ${messageBody}`);

      return {
        success: true,
        sid: `SM_MOCK_${Date.now()}`,
        messageBody,
      };
    }

    try {
      const response = await this.client.messages.create({
        to: toPhone,
        from: fromPhone,
        body: messageBody,
      });

      console.log(`✅ Twilio SMS dispatched successfully! SID: ${response.sid} (To: ${toPhone})`);
      return {
        success: true,
        sid: response.sid,
        messageBody,
      };
    } catch (error: any) {
      console.error(`❌ Twilio SMS dispatch failed:`, error?.message || error);
      return {
        success: false,
        error: error?.message || 'Unknown Twilio dispatch error',
        messageBody,
      };
    }
  }
}

export const smsService = new SmsService();
