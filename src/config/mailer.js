import {
  BREVO_API_KEY,
  BREVO_SENDER_EMAIL,
  BREVO_SENDER_NAME,
} from './env.js'

let testEmailTransport = null

// Integration tests install a capture function; production continues to use
// Brevo and test runs never send messages to external recipients.
export const setEmailTransportForTests = (transport) => {
  if (typeof transport !== 'function') throw new TypeError('Email transport must be a function')
  testEmailTransport = transport
}

// Disabled: Gmail SMTP blocked on Render free tier, replaced by Brevo API
/*
import nodemailer from 'nodemailer'

const gmailConfigured = Boolean(EMAIL_USER && EMAIL_PASS)
const gmailAppPassword = EMAIL_PASS?.replace(/\s+/g, '')

export const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  ...(gmailConfigured
    ? { auth: { user: EMAIL_USER, pass: gmailAppPassword } }
    : {}),
  pool: true,
  maxConnections: 3,
  maxMessages: 100,
})

export async function sendEmail({ to, subject, text, html }) {
  if (testEmailTransport) return testEmailTransport({ to, subject, text, html })
  if (!gmailConfigured) {
    throw new Error('Gmail mail is not configured. Set EMAIL_USER and EMAIL_PASS.')
  }
  if (!to || !subject || (!text && !html)) {
    throw new Error('Email requires a recipient, subject, and text or HTML body.')
  }

  return transporter.sendMail({
    from: EMAIL_USER,
    to,
    subject,
    text,
    ...(html ? { html } : {}),
  })
}
*/

export async function sendEmail({ to, subject, text, html }) {
  if (testEmailTransport) return testEmailTransport({ to, subject, text, html })
  if (!BREVO_API_KEY || !BREVO_SENDER_EMAIL || !BREVO_SENDER_NAME) {
    throw new Error('Brevo mail is not configured. Set BREVO_API_KEY, BREVO_SENDER_EMAIL, and BREVO_SENDER_NAME.')
  }
  if (!to || !subject || (!text && !html)) {
    throw new Error('Email requires a recipient, subject, and text or HTML body.')
  }

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': BREVO_API_KEY,
      'Content-Type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
      to: [{ email: to }],
      subject,
      ...(html ? { htmlContent: html } : {}),
      ...(text ? { textContent: text } : {}),
    }),
  })

  if (!response.ok) {
    const responseBody = await response.text()
    let brevoMessage = responseBody
    try {
      const parsedBody = JSON.parse(responseBody)
      brevoMessage = parsedBody.message || responseBody
    } catch {
      // Keep the response text when Brevo does not return JSON.
    }
    throw new Error(`Brevo email request failed with status ${response.status}: ${brevoMessage}`)
  }

  return response.json()
}
