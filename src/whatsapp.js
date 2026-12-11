'use strict';

async function sendWhatsAppMessage({
  to,
  text,
  token = process.env.WHATSAPP_ACCESS_TOKEN,
  phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID,
  apiVersion = process.env.WHATSAPP_API_VERSION || 'v22.0',
  templateName = process.env.WHATSAPP_TEMPLATE_NAME,
  templateLanguage = process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US',
  fetchImpl = fetch,
}) {
  if (!token || !phoneNumberId) throw new Error('WhatsApp sending is not configured');
  if (!/^\+?[1-9]\d{7,14}$/.test(to)) throw new TypeError('Recipient must be an international phone number');
  if (!/^\d+$/.test(phoneNumberId) || !/^v\d+\.\d+$/.test(apiVersion)) {
    throw new TypeError('WhatsApp API configuration is invalid');
  }
  if (templateName && (!/^[a-z0-9_]+$/.test(templateName)
      || !/^[a-z]{2}_[A-Z]{2}$/.test(templateLanguage))) {
    throw new TypeError('WhatsApp template configuration is invalid');
  }

  const message = templateName
    ? {
      type: 'template',
      template: {
        name: templateName,
        language: { code: templateLanguage },
        components: [{
          type: 'body',
          parameters: [{ type: 'text', text }],
        }],
      },
    }
    : { type: 'text', text: { body: text } };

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
        ...message,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error('WhatsApp message could not be delivered');
}

module.exports = { sendWhatsAppMessage };
