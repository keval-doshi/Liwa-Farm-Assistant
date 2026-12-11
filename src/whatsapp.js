'use strict';

async function sendWhatsAppMessage({
  to,
  text,
  token = process.env.WHATSAPP_ACCESS_TOKEN,
  phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID,
  apiVersion = process.env.WHATSAPP_API_VERSION || 'v22.0',
  fetchImpl = fetch,
}) {
  if (!token || !phoneNumberId) throw new Error('WhatsApp sending is not configured');
  if (!/^\+?[1-9]\d{7,14}$/.test(to)) throw new TypeError('Recipient must be an international phone number');
  if (!/^\d+$/.test(phoneNumberId) || !/^v\d+\.\d+$/.test(apiVersion)) {
    throw new TypeError('WhatsApp API configuration is invalid');
  }

  const response = await fetchImpl(
    `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { body: text },
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error('WhatsApp message could not be delivered');
}

module.exports = { sendWhatsAppMessage };
