# BookOS Backend

Complete automation backend for the BookOS bookkeeping platform.

## What This Does

| Endpoint | Purpose |
|---|---|
| `GET /` | Health check |
| `GET /webhook/whatsapp` | WhatsApp webhook verification |
| `POST /webhook/whatsapp` | Handles all incoming WhatsApp messages |
| `POST /api/send-reminder` | Send document reminder to a client |
| `POST /api/send-payment-reminder` | Send invoice payment reminder |
| `POST /api/ai-chat` | AI chat for bookkeeper and client portals |
| `POST /api/process-document` | Classify document with Gemini Vision |
| `POST /webhook/payfast` | Handle PayFast subscription payments |

## Scheduled Jobs

| Job | Schedule | What it does |
|---|---|---|
| SARS Deadline Alerts | Every day 7AM | WhatsApp alerts for deadlines in 14, 7, or 2 days |
| Monthly Submission Links | 1st of month 8AM | Sends document submission request to all clients |
| Missing Doc Reminders | 7th of month 9AM | Chases clients with incomplete submissions |

## Setup

### 1. Clone and install
```bash
git clone https://github.com/yourusername/bookos-backend
cd bookos-backend
npm install
```

### 2. Set up environment variables
```bash
cp .env.example .env
```
Edit `.env` and fill in all your real values.

### 3. Get your Firebase service account key
- Go to Firebase Console
- Project Settings → Service Accounts
- Click "Generate New Private Key"
- Download the JSON file
- Copy `project_id`, `private_key`, and `client_email` into your `.env`

### 4. Run locally
```bash
npm start
```
Server runs at `http://localhost:3000`

## Deploy to Render (Free)

1. Push code to GitHub (the `.env` file is git-ignored — never committed)
2. Go to render.com and sign up with GitHub
3. Click **New → Web Service**
4. Connect your `bookos-backend` repository
5. Set:
   - **Environment:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `node index.js`
6. Click **Environment** in the left menu
7. Add each variable from your `.env` file manually
8. Click **Deploy**

Your backend will be live at: `https://bookos-backend.onrender.com`

## Register WhatsApp Webhook

Once deployed go to:
- developers.facebook.com → Your App → WhatsApp → Configuration
- Webhook URL: `https://bookos-backend.onrender.com/webhook/whatsapp`
- Verify Token: `bookos2026`
- Subscribe to: `messages`

## Connect to BookOS Frontend

In your BookOS app (in AI Studio) replace toast placeholders with real API calls:

```javascript
// Send document reminder
await fetch('https://bookos-backend.onrender.com/api/send-reminder', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ clientId: 'client123' })
});

// AI chat
const res = await fetch('https://bookos-backend.onrender.com/api/ai-chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message: 'What is my VAT?', clientId: 'client123' })
});
const { reply } = await res.json();
```
