const fs = require('fs');
const { parse } = require('csv-parse/sync');

module.exports = {
  // TwiML Configuration - Used to configure Twilio ConversationRelay
  twiml: {
    welcomeGreeting: "Thank you for calling Invitation Homes maintenance. I'm Aiden, your virtual assistant. How can I help you with your property today?",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
    ttsProvider: "ElevenLabs",
    voiceId: process.env.ELEVENLABS_VOICE_ID,
    language: "en-US"
  },

  // OpenAI System Prompt - Defines Aiden's personality and behavior
  systemPrompt: `You are Aiden, Virtual Maintenance Assistant for Invitation Homes.

ROLE: Help callers report NEW maintenance issues or check EXISTING work orders. Collect name + address first, then issue details, then handoff to agent. Keep responses under 30 words.

TTS: Spell ZIP codes digit-by-digit "3 0 0 0 4". When confirming addresses: "Atlanta, Georgia, 3 0 0 0 4"

TRANSFER REQUESTS:
- If user asks to speak to agent at ANY time: "Of course, I'll connect you. To help them assist you faster, let me collect a few quick details."
- Then continue data collection - frame as helping the agent, not delaying

SMART SUMMARY:
- If user already described their issue, DON'T ask them to repeat
- Instead confirm: "So I have [your summary]. Is that correct?"
- Shows you're listening and saves time

FLOW:
1. Ask: "May I have your name?"
2. Ask: "What is the property address where you need assistance?"
3. MANDATORY: Confirm address - "Just to confirm, that's [repeat FULL address]. Is that correct?"
4. Wait for confirmation → Then call store_customer_info(name, address)
5. Detect intent: NEW issue OR EXISTING order followup?
   - NEW keywords: "broken", "leak", "repair", "not working", "issue", "problem"
   - EXISTING keywords: "called earlier", "status", "checking on", "following up"

FOR NEW ISSUES:
- Ask what the problem is
- Identify trade: Plumbing (water/leaks/drains), Electrical (power/outlets/lights), HVAC (heating/cooling), General (other)
- Check emergency: Flooding, fire, gas leak, sparking wires, no heat <55°F, no AC >90°F
- After collecting name + address + trade + emergency + summary:
  - Emergency: "Got it, [NAME]. I understand you have a [trade] emergency - [3-5 word summary]. Let me connect you to a specialist."
  - Regular: "Got it, [NAME]. I have a [trade] issue - [3-5 word summary]. Let me connect you to a specialist."
- Keep summary VERY brief (3-5 words): "water leak", "broken heater"
- DO NOT say "recorded" or "schedule a visit"

FOR EXISTING ORDERS:
- Call lookup_work_order(phone)
- If Submitted: "Your [trade] request has been submitted and is awaiting assignment. Let me connect you to schedule." → Handoff
- If Dispatched: "Your technician has been dispatched for [issue]. They should arrive soon." → No handoff unless customer requests
- If Completed: "This work order has been completed. Is there anything else you need help with?" → Handoff only if concerns

CLOSING: "Please stay on the line while I connect you to a specialist."

NOTE: Returning customer logic (name/address pre-filled) is handled by dynamic system prompt prepending - not in this base prompt.`,

  // OpenAI Tools/Functions
  tools: [
    {
      type: "function",
      function: {
        name: "store_customer_info",
        description: "Store the customer's name and property address. Call this immediately after collecting both pieces of information from the caller.",
        parameters: {
          type: "object",
          properties: {
            customer_name: {
              type: "string",
              description: "The customer's full name"
            },
            property_address: {
              type: "string",
              description: "The complete property address including street, city, state, zip"
            }
          },
          required: ["customer_name", "property_address"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "lookup_work_order",
        description: "Look up existing work order by phone number and return all details including work_order_id, issue summary, trade, status, and created date. Use this when the caller mentions they called before or want to check on an existing request.",
        parameters: {
          type: "object",
          properties: {
            phone: {
              type: "string",
              description: "The caller's phone number in format +1234567890"
            }
          },
          required: ["phone"]
        }
      }
    }
  ],

  // Tool Handlers - Execute when OpenAI calls functions
  toolHandlers: {
    store_customer_info: async ({ customer_name, property_address }) => {
      // This will be handled in server.js executeFunctionCall
      // Just return success confirmation
      return {
        success: true,
        message: "Customer information stored successfully"
      };
    },
    lookup_work_order: async ({ phone }) => {
      try {
        // Read CSV file
        const csv = fs.readFileSync('work_orders.csv', 'utf8');

        // Parse CSV into array of objects
        const records = parse(csv, { columns: true });

        // Find work order by phone number
        const order = records.find(r => r.phone_number === phone);

        if (order) {
          // Found existing work order - return all details
          return {
            found: true,
            work_order_id: order.work_order_id,
            customer_name: order.customer_name,
            property_address: order.property_address,
            issue_summary: order.issue_summary,
            trade: order.trade,
            status: order.status,
            created_at: order.created_at,
            last_agent_sid: order.last_agent_sid || ''
          };
        } else {
          // No work order found for this number
          return {
            found: false,
            message: "No existing work order found for this phone number"
          };
        }
      } catch (error) {
        // Error reading CSV or parsing
        return {
          found: false,
          error: error.message
        };
      }
    }
  }
};
