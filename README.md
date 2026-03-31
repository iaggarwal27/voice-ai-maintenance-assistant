# Voice AI Maintenance Assistant

Real-time voice AI assistant for property maintenance intake with intelligent routing and seamless handoff to human agents.

![Dashboard Screenshot](dashboard-screenshot.png)

*Live dashboard showing real-time conversation flow, work order management, and AI-powered analytics.*

## 🎯 Overview

Automated voice assistant that handles maintenance request intake, classifies issues, detects emergencies, and transfers to human agents with complete context. Built with Twilio ConversationRelay, OpenAI GPT-4o, and Flex.

## ✨ Features

- **Voice Conversations** - Natural dialog with real-time responses
- **Intent Detection** - Identifies new issues vs. existing work order inquiries
- **Emergency Classification** - Flags urgent situations (flooding, gas leaks, electrical)
- **Work Order Lookup** - Retrieves existing customer requests
- **Known Agent Routing** - Routes returning customers to their previous agent
- **Live Dashboard** - Real-time monitoring with WebSocket
- **AI Analytics** - Automated conversation analysis and summaries

## 🏗️ Architecture

```
Caller → ConversationRelay → Node.js Backend → Flex Agent
         (Voice I/O)         (OpenAI GPT-4o)   (+ Work Orders)
                                    ↓
                             Live Dashboard
```

**Related Repository:**
- **[Flex Plugin - Work Order Manager](https://github.com/iaggarwal27/flex-plugin-work-order-manager)** - Agent desktop plugin displaying customer profiles and work order history

## 🚀 Quick Start

### Prerequisites
- Node.js 18+
- Twilio Account (ConversationRelay + Flex)
- OpenAI API Key
- ElevenLabs Voice ID
- ngrok

### Installation

1. Clone and install:
```bash
git clone <your-repo-url>
cd ConvoRelay+FlexDemo
npm install
```

2. Configure environment:
```env
# Create .env file
# Twilio
TWILIO_ACCOUNT_SID=your_account_sid
TWILIO_AUTH_TOKEN=your_auth_token
TWILIO_PHONE_NUMBER=your_twilio_number

# Twilio Flex
FLEX_WORKSPACE_SID=your_flex_workspace_sid
FLEX_WORKFLOW_SID=your_flex_workflow_sid
INTELLIGENCE_SERVICE_SID=your_intelligence_sid

# OpenAI
OPENAI_API_KEY=your_openai_key

# ElevenLabs (Voice ID only - API handled by Twilio)
ELEVENLABS_VOICE_ID=your_voice_id

# Server
PORT=3000
NGROK_SUBDOMAIN=your_subdomain
```

3. Start:
```bash
npm start
```

4. Access dashboard:
```
http://localhost:3000
```

## 📁 Project Structure

```
├── server.js                          # Main application
├── sms-handler.js                     # SMS handler
├── use-cases/
│   └── maintenance-assistant.js       # AI configuration
├── public/
│   └── dashboard.html                 # Monitoring UI
├── work_orders.csv                    # Work orders (gitignored)
├── work_orders_template.csv           # CSV template
└── CSV_SCHEMA.md                      # Schema documentation
```

## 🎬 How It Works

1. **Customer calls** Twilio number
2. **AI greets** and detects intent
3. **Collects information** - name, address, issue details
4. **Classifies** - new issue, existing order, or both
5. **Detects emergencies** - critical situations
6. **Hands off to agent** with full context
7. **Saves work order** to CSV

## 🔧 Configuration

### AI Assistant

Edit `use-cases/maintenance-assistant.js`:

```javascript
module.exports = {
  twiml: {
    welcomeGreeting: "Your message...",
    transcriptionProvider: "Deepgram",
    ttsProvider: "ElevenLabs"
  },
  systemPrompt: `AI instructions...`,
  tools: [...],
  toolHandlers: {...}
};
```

### Work Orders

See [CSV_SCHEMA.md](CSV_SCHEMA.md) for field definitions.

## 🛠️ Tech Stack

- **Backend:** Node.js, Fastify
- **AI:** OpenAI GPT-4o
- **Voice:** Twilio ConversationRelay, Deepgram, ElevenLabs
- **Contact Center:** Twilio Flex, TaskRouter
- **Analytics:** Conversational Intelligence
- **Storage:** CSV

## 🐛 Troubleshooting

**Connection issues?**
- Check environment variables
- Verify ngrok is running
- Confirm Twilio webhooks configured

**Performance issues?**
- Check OpenAI API status
- Review server logs
- Monitor dashboard metrics

**Work orders not saving?**
- Verify CSV file exists with headers
- Check file permissions
- Review console logs

## 📝 Development

For detailed development guidelines, see [CLAUDE.md](CLAUDE.md).

### Testing Scenarios

- **New issue:** "I have a leak in my bathroom"
- **Existing order:** "I called earlier about my HVAC"
- **Both:** Existing order + new issue
- **Interruption:** Interrupt AI mid-sentence

## 📄 License

MIT License

## 🙏 Acknowledgments

Built with Twilio ConversationRelay, OpenAI GPT-4o, and Twilio Flex.

---

**Built with:** Voice AI • Real-time Streaming • Intelligent Routing
