require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cron = require('node-cron');
const admin = require('firebase-admin');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── FIREBASE INIT ─────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
  }),
});
const db = admin.firestore();

// ─── HELPERS ───────────────────────────────────────────────────

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

// Send a WhatsApp text message
async function sendWhatsApp(to, message) {
  try {
    await axios.post(
      `https://graph.facebook.com/v18.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: message },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json',
        },
      }
    );
    log(`WhatsApp sent to ${to}`);
    return true;
  } catch (err) {
    log(`WhatsApp send failed to ${to}: ${err.message}`);
    return false;
  }
}

// Call Gemini API
async function callGemini(prompt, maxTokens = 300) {
  try {
    const res = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.3 },
      }
    );
    return res.data.candidates[0].content.parts[0].text;
  } catch (err) {
    log(`Gemini call failed: ${err.message}`);
    return null;
  }
}

// Get current month name
function currentMonth() {
  return new Date().toLocaleString('en-ZA', { month: 'long', year: 'numeric' });
}

// Days until a date
function daysUntil(dateStr) {
  const now = new Date();
  const target = new Date(dateStr);
  const diff = Math.ceil((target - now) / (1000 * 60 * 60 * 24));
  return diff;
}

// ─── HEALTH CHECK ──────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'BookOS Backend',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
  });
});

// ─── WHATSAPP WEBHOOK VERIFICATION ─────────────────────────────
app.get('/webhook/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === 'bookos2026') {
    log('WhatsApp webhook verified');
    res.status(200).send(challenge);
  } else {
    log('WhatsApp webhook verification failed');
    res.sendStatus(403);
  }
});

// ─── WHATSAPP INCOMING MESSAGE HANDLER ─────────────────────────
app.post('/webhook/whatsapp', async (req, res) => {
  res.sendStatus(200); // Always respond immediately to Meta

  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const message = change?.value?.messages?.[0];

    if (!message) return;

    const senderPhone = message.from;
    const messageType = message.type;
    const messageText = messageType === 'text' ? message.text.body : null;
    const hasMedia = messageType === 'image' || messageType === 'document';

    log(`Incoming WhatsApp from ${senderPhone}: ${messageText || '[media]'}`);

    // ── Is this the bookkeeper? ──────────────────────────────
    if (senderPhone === process.env.BOOKKEEPER_WHATSAPP) {
      await handleBookkeeperMessage(senderPhone, messageText);
      return;
    }

    // ── Is this a registered client? ────────────────────────
    const clientSnap = await db
      .collection('clients')
      .where('whatsapp', '==', senderPhone)
      .limit(1)
      .get();

    if (clientSnap.empty) {
      await sendWhatsApp(
        senderPhone,
        'Hi! Your number is not registered with BookOS. Please contact your bookkeeper to get set up on the platform.'
      );
      return;
    }

    const clientDoc = clientSnap.docs[0];
    const client = { id: clientDoc.id, ...clientDoc.data() };

    // ── Handle media (document submission) ──────────────────
    if (hasMedia) {
      await handleClientDocument(senderPhone, client, message);
      return;
    }

    // ── Handle text messages ─────────────────────────────────
    const text = (messageText || '').toLowerCase();

    if (text.includes('status') || text.includes('documents') || text.includes('submitted')) {
      await handleStatusCheck(senderPhone, client);
    } else if (text.includes('vat') || text.includes('deadline') || text.includes('due') || text.includes('when')) {
      await handleDeadlineQuery(senderPhone, client);
    } else {
      await handleClientAIChat(senderPhone, client, messageText);
    }
  } catch (err) {
    log(`WhatsApp handler error: ${err.message}`);
  }
});

// ── BOOKKEEPER MESSAGE HANDLER ───────────────────────────────
async function handleBookkeeperMessage(phone, text) {
  try {
    // Get all clients for context
    const clientsSnap = await db.collection('clients').get();
    const clients = clientsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

    // Get all deadlines
    const deadlinesSnap = await db.collection('deadlines').where('status', '==', 'Pending').get();
    const deadlines = deadlinesSnap.docs.map((d) => d.data());

    // Get outstanding invoices
    const invoicesSnap = await db.collection('invoices').where('status', 'in', ['Outstanding', 'Overdue']).get();
    const invoices = invoicesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

    const firmContext = `
FIRM DATA:
Clients (${clients.length} total): ${clients.map((c) => `${c.name} — Status: ${c.status} — VAT: R${c.vat_due || 0}`).join(', ')}
Pending Deadlines: ${deadlines.map((d) => `${d.client_name} — ${d.type} — Due: ${d.due_date} — R${d.amount}`).join(', ')}
Outstanding Invoices: ${invoices.map((i) => `${i.client_name} — ${i.invoice_number} — R${i.amount} — Due: ${i.due_date}`).join(', ')}
`;

    const prompt = `You are BookOS AI — the intelligent assistant for a South African bookkeeping firm. You have full access to all firm data. Answer questions concisely and help execute tasks. Always use ZAR. Keep responses under 200 words. Use simple formatting for WhatsApp.

${firmContext}

BOOKKEEPER'S MESSAGE: ${text}`;

    const reply = await callGemini(prompt);
    await sendWhatsApp(phone, reply || 'Sorry, I could not process that request right now. Please try again.');
  } catch (err) {
    log(`Bookkeeper handler error: ${err.message}`);
    await sendWhatsApp(phone, 'Something went wrong. Please try again in a moment.');
  }
}

// ── CLIENT DOCUMENT HANDLER ──────────────────────────────────
async function handleClientDocument(phone, client, message) {
  try {
    // Save document record to Firestore
    await db.collection('clients').doc(client.id).collection('documents').add({
      type: 'Unknown — pending classification',
      status: 'Received',
      submitted_via: 'WhatsApp',
      submitted_at: admin.firestore.FieldValue.serverTimestamp(),
      message_id: message.id,
      confidence_score: 0,
    });

    // Count submitted docs this month
    const docsSnap = await db
      .collection('clients')
      .doc(client.id)
      .collection('documents')
      .where('status', 'in', ['Received', 'Submitted'])
      .get();

    const count = docsSnap.size;

    await sendWhatsApp(
      phone,
      `✅ Document received!\n\nClient: ${client.name}\nTotal submitted this month: ${count} of 7\n\nStill needed:\n□ Bank Statement\n□ Invoices\n□ Receipts\n□ Payslips\n□ Utility Bills\n□ Petty Cash\n□ Credit Card Statement\n\nSend the remaining documents when ready. Deadline: 15th of the month.`
    );

    // Notify bookkeeper
    await sendWhatsApp(
      process.env.BOOKKEEPER_WHATSAPP,
      `📄 New document received!\n\nClient: ${client.name}\nSubmitted via: WhatsApp\nTime: ${new Date().toLocaleString('en-ZA')}\n\nLog in to BookOS to review and classify.`
    );
  } catch (err) {
    log(`Document handler error: ${err.message}`);
  }
}

// ── CLIENT STATUS CHECK ──────────────────────────────────────
async function handleStatusCheck(phone, client) {
  try {
    const docsSnap = await db
      .collection('clients')
      .doc(client.id)
      .collection('documents')
      .get();

    const submitted = docsSnap.size;
    const required = 7;
    const missing = Math.max(0, required - submitted);

    await sendWhatsApp(
      phone,
      `📋 *${client.name} — ${currentMonth()} Status*\n\nDocuments submitted: ${submitted} of ${required}\nStill missing: ${missing}\n\nNext SARS deadline: ${client.next_deadline || 'Check with your bookkeeper'}\nVAT due: R${client.vat_due || 0}\n\nSend outstanding documents directly to this chat.\nReply with any questions.`
    );
  } catch (err) {
    log(`Status check error: ${err.message}`);
  }
}

// ── CLIENT DEADLINE QUERY ────────────────────────────────────
async function handleDeadlineQuery(phone, client) {
  try {
    const deadlinesSnap = await db
      .collection('clients')
      .doc(client.id)
      .collection('deadlines')
      .where('status', '==', 'Pending')
      .orderBy('due_date')
      .limit(3)
      .get();

    if (deadlinesSnap.empty) {
      await sendWhatsApp(
        phone,
        `📅 *${client.name} — Deadlines*\n\nNo pending SARS deadlines found for this period.\n\nYour bookkeeper will notify you when the next submission is due.`
      );
      return;
    }

    const lines = deadlinesSnap.docs
      .map((d) => {
        const data = d.data();
        const days = daysUntil(data.due_date);
        const urgency = days <= 2 ? '🔴' : days <= 7 ? '🟡' : '🟢';
        return `${urgency} ${data.type} — Due: ${data.due_date} (${days} days) — R${data.amount}`;
      })
      .join('\n');

    await sendWhatsApp(
      phone,
      `📅 *${client.name} — Upcoming Deadlines*\n\n${lines}\n\nYour bookkeeper will confirm all amounts before submission. Reply STATUS to check your documents.`
    );
  } catch (err) {
    log(`Deadline query error: ${err.message}`);
  }
}

// ── CLIENT AI CHAT ───────────────────────────────────────────
async function handleClientAIChat(phone, client, text) {
  try {
    const prompt = `You are BookOS AI — a friendly financial assistant for a South African small business. You ONLY answer questions about this specific client's finances. Always say their bookkeeper will confirm any tax advice. Keep responses under 150 words. Use ZAR. Format for WhatsApp.

CLIENT DATA:
Business: ${client.name}
Contact: ${client.contact_person}
VAT Due This Month: R${client.vat_due || 0}
Next SARS Deadline: ${client.next_deadline || 'Not set'}
Status: ${client.status || 'Active'}
Monthly Fee: R${client.monthly_fee || 0}

CLIENT'S QUESTION: ${text}`;

    const reply = await callGemini(prompt);
    await sendWhatsApp(
      phone,
      reply || 'I could not answer that right now. Please contact your bookkeeper directly for assistance.'
    );
  } catch (err) {
    log(`Client AI chat error: ${err.message}`);
  }
}

// ─── SEND DOCUMENT REMINDER ────────────────────────────────────
app.post('/api/send-reminder', async (req, res) => {
  try {
    const { clientId } = req.body;
    if (!clientId) return res.status(400).json({ error: 'clientId required' });

    const clientDoc = await db.collection('clients').doc(clientId).get();
    if (!clientDoc.exists) return res.status(404).json({ error: 'Client not found' });

    const client = clientDoc.data();
    if (!client.whatsapp) return res.status(400).json({ error: 'Client has no WhatsApp number' });

    const message = `Hi ${client.contact_person} 👋\n\nThis is a reminder from your bookkeeper.\n\nYour *${currentMonth()}* document submission is incomplete.\n\nPlease send the outstanding documents as soon as possible. The deadline is the 15th of the month.\n\nReply to this message to submit your documents or ask questions.\n\n— BookOS`;

    const sent = await sendWhatsApp(client.whatsapp, message);

    // Log reminder in Firestore
    await db.collection('clients').doc(clientId).update({
      last_reminder_sent: admin.firestore.FieldValue.serverTimestamp(),
    });

    res.json({ success: sent, message: `Reminder sent to ${client.name}` });
  } catch (err) {
    log(`Send reminder error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ─── SEND PAYMENT REMINDER ──────────────────────────────────────
app.post('/api/send-payment-reminder', async (req, res) => {
  try {
    const { invoiceId } = req.body;
    if (!invoiceId) return res.status(400).json({ error: 'invoiceId required' });

    const invoiceDoc = await db.collection('invoices').doc(invoiceId).get();
    if (!invoiceDoc.exists) return res.status(404).json({ error: 'Invoice not found' });

    const invoice = invoiceDoc.data();

    // Get client WhatsApp
    const clientDoc = await db.collection('clients').doc(invoice.client_id).get();
    const client = clientDoc.data();

    if (!client?.whatsapp) return res.status(400).json({ error: 'Client has no WhatsApp number' });

    const message = `Hi ${client.contact_person} 👋\n\nThis is a payment reminder from your bookkeeper.\n\n*Invoice: ${invoice.invoice_number}*\nAmount: R${invoice.amount}\nDue Date: ${invoice.due_date}\nStatus: ${invoice.status}\n\nPlease arrange payment at your earliest convenience.\n\nContact your bookkeeper if you have any questions.\n\n— BookOS`;

    const sent = await sendWhatsApp(client.whatsapp, message);
    res.json({ success: sent, message: `Payment reminder sent to ${client.name}` });
  } catch (err) {
    log(`Payment reminder error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ─── AI CHAT ENDPOINT ───────────────────────────────────────────
app.post('/api/ai-chat', async (req, res) => {
  try {
    const { message, clientId, role } = req.body;
    if (!message) return res.status(400).json({ error: 'message required' });

    let context = '';

    if (clientId) {
      const clientDoc = await db.collection('clients').doc(clientId).get();
      if (clientDoc.exists) {
        const client = clientDoc.data();
        context = `Client: ${client.name}, VAT Due: R${client.vat_due || 0}, Deadline: ${client.next_deadline || 'N/A'}, Status: ${client.status}`;
      }
    }

    const systemPrompt =
      role === 'bookkeeper'
        ? `You are BookOS AI assistant for a South African bookkeeper. Be professional and concise. Use ZAR. ${context}`
        : `You are BookOS AI for a South African business client. Only answer about their finances. Say bookkeeper will confirm tax advice. Use ZAR. ${context}`;

    const reply = await callGemini(`${systemPrompt}\n\nUser: ${message}`);
    res.json({ reply: reply || 'I could not process that request. Please try again.' });
  } catch (err) {
    log(`AI chat error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ─── PROCESS DOCUMENT WITH GEMINI VISION ───────────────────────
app.post('/api/process-document', async (req, res) => {
  try {
    const { fileData, mimeType, clientId } = req.body;
    if (!fileData || !mimeType || !clientId)
      return res.status(400).json({ error: 'fileData, mimeType and clientId required' });

    const prompt = `You are a document classifier for a South African bookkeeping firm. Analyze this document and respond ONLY in valid JSON with no markdown. Use these exact fields: {"document_type": "one of: Bank Statement, Invoice, Receipt, Payslip, Utility Bill, Petty Cash, Credit Card Statement, Other", "vendor_name": "string or null", "date": "YYYY-MM-DD or null", "amount_zar": "number or null", "vat_number": "string or null", "confidence_score": "number 0-100"}`;

    const res2 = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        contents: [
          {
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mimeType, data: fileData } },
            ],
          },
        ],
      }
    );

    const raw = res2.data.candidates[0].content.parts[0].text;
    const clean = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);

    // Save to Firestore
    await db.collection('clients').doc(clientId).collection('documents').add({
      ...parsed,
      status: 'Submitted',
      submitted_via: 'Upload',
      submitted_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    res.json({ success: true, classification: parsed });
  } catch (err) {
    log(`Document processing error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ─── PAYFAST WEBHOOK ────────────────────────────────────────────
app.post('/webhook/payfast', async (req, res) => {
  try {
    res.sendStatus(200); // Always respond 200 immediately

    const { payment_status, amount_gross, email_address, m_payment_id, item_name } = req.body;

    log(`PayFast webhook: ${payment_status} — ${email_address} — R${amount_gross}`);

    if (payment_status !== 'COMPLETE') return;

    // Determine plan from amount
    const amount = parseFloat(amount_gross);
    const plan = amount >= 1599 ? 'growth' : amount >= 4999 ? 'enterprise' : 'starter';

    // Find or create subscription in Firestore
    const subsRef = db.collection('subscriptions');
    const existing = await subsRef.where('email', '==', email_address).limit(1).get();

    const nextPayment = new Date();
    nextPayment.setDate(nextPayment.getDate() + 30);

    if (existing.empty) {
      // New subscriber
      await subsRef.add({
        email: email_address,
        plan,
        status: 'active',
        amount: amount_gross,
        payment_id: m_payment_id,
        item_name,
        last_payment: admin.firestore.FieldValue.serverTimestamp(),
        next_payment: admin.firestore.Timestamp.fromDate(nextPayment),
        created_at: admin.firestore.FieldValue.serverTimestamp(),
      });
      log(`New subscriber: ${email_address} on ${plan} plan`);
    } else {
      // Renewal
      await existing.docs[0].ref.update({
        status: 'active',
        plan,
        last_payment: admin.firestore.FieldValue.serverTimestamp(),
        next_payment: admin.firestore.Timestamp.fromDate(nextPayment),
      });
      log(`Renewed subscription: ${email_address}`);
    }
  } catch (err) {
    log(`PayFast webhook error: ${err.message}`);
  }
});

// ─── CRON — DAILY SARS DEADLINE ALERTS (7AM) ───────────────────
cron.schedule('0 7 * * *', async () => {
  log('Running daily SARS deadline alerts...');
  try {
    const snap = await db.collection('deadlines').where('status', '==', 'Pending').get();
    let alertsSent = 0;

    for (const doc of snap.docs) {
      const d = doc.data();
      const days = daysUntil(d.due_date);

      if ([14, 7, 2].includes(days)) {
        const urgency = days <= 2 ? '🔴 URGENT' : days <= 7 ? '🟡 WARNING' : '🟢 REMINDER';
        const message = `${urgency} — BookOS Deadline Alert\n\nClient: ${d.client_name}\nType: ${d.type}\nDue: ${d.due_date} (${days} days away)\nAmount: R${d.amount}\n\nPlease ensure this is filed before the due date to avoid SARS penalties.`;

        await sendWhatsApp(process.env.BOOKKEEPER_WHATSAPP, message);
        alertsSent++;
      }
    }
    log(`SARS alerts done — ${alertsSent} sent`);
  } catch (err) {
    log(`SARS alerts cron error: ${err.message}`);
  }
});

// ─── CRON — MONTHLY SUBMISSION LINKS (1ST OF MONTH 8AM) ────────
cron.schedule('0 8 1 * *', async () => {
  log('Running monthly submission link sender...');
  try {
    const snap = await db.collection('clients').where('status', '==', 'active').get();
    let sent = 0;

    for (const doc of snap.docs) {
      const client = doc.data();
      if (!client.whatsapp) continue;

      const message = `Hi ${client.contact_person} 👋\n\nYour *${currentMonth()}* document submission is now open!\n\nPlease send the following documents:\n□ Bank Statement\n□ Supplier Invoices\n□ Receipts\n□ Staff Payslips\n□ Utility Bills\n□ Petty Cash\n□ Credit Card Statement\n\n📅 Deadline: 15th of the month\n\nJust reply to this message with each document as a photo or PDF. Our AI will automatically classify and store them.\n\n— BookOS`;

      await sendWhatsApp(client.whatsapp, message);
      sent++;

      // Small delay to avoid rate limiting
      await new Promise((r) => setTimeout(r, 500));
    }
    log(`Monthly links sent — ${sent} clients`);
  } catch (err) {
    log(`Monthly links cron error: ${err.message}`);
  }
});

// ─── CRON — MISSING DOC REMINDERS (7TH OF MONTH 9AM) ──────────
cron.schedule('0 9 7 * *', async () => {
  log('Running missing document reminders...');
  try {
    const snap = await db.collection('clients').where('status', '==', 'active').get();
    let sent = 0;

    for (const doc of snap.docs) {
      const client = doc.data();
      if (!client.whatsapp) continue;

      // Count this month's submitted docs
      const docsSnap = await db
        .collection('clients')
        .doc(doc.id)
        .collection('documents')
        .get();

      if (docsSnap.size < 7) {
        const missing = 7 - docsSnap.size;
        const message = `Hi ${client.contact_person} 👋\n\nJust a reminder — your *${currentMonth()}* submission is still incomplete.\n\nYou have submitted ${docsSnap.size} of 7 documents. Still missing: ${missing} document${missing > 1 ? 's' : ''}.\n\n⏰ Deadline: 15th of the month\n\nPlease send the outstanding documents to this chat as soon as possible.\n\n— BookOS`;

        await sendWhatsApp(client.whatsapp, message);
        sent++;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    log(`Missing doc reminders sent — ${sent} clients`);
  } catch (err) {
    log(`Missing doc cron error: ${err.message}`);
  }
});

// ─── START SERVER ───────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  log(`BookOS Backend running on port ${PORT}`);
  log('Scheduled jobs: SARS alerts 7AM daily, Monthly links 1st 8AM, Missing docs 7th 9AM');
});
