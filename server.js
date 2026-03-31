require('dotenv').config();
const fastify = require('fastify')({ logger: false });
const websocketPlugin = require('@fastify/websocket');
const fastifyStatic = require('@fastify/static');
const fastifyFormbody = require('@fastify/formbody');
const fastifyCors = require('@fastify/cors');
const path = require('path');
const chalk = require('chalk');
const ngrok = require('ngrok');
const OpenAI = require('openai');
const fs = require('fs');
const { parse } = require('csv-parse/sync');
const { stringify} = require('csv-stringify/sync');

// Register form body parser for Twilio webhooks
fastify.register(fastifyFormbody);

// Register CORS middleware to allow Flex plugin to access API
fastify.register(fastifyCors, {
  origin: [
    'https://flex.twilio.com',           // Production Flex
    'http://localhost:3000',              // Local backend
    'http://localhost:3001',              // Plugin dev server
    /^https:\/\/flex\.twilio\.com$/,      // Flex production regex
  ],
  credentials: true,                      // Allow cookies/auth headers
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
});

// Load use case configuration
const useCase = require('./use-cases/maintenance-assistant');

// Initialize OpenAI client
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Initialize SMS Handler
const SMSHandler = require('./sms-handler');
const smsHandler = new SMSHandler(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN,
  process.env.TWILIO_PHONE_NUMBER
);

// Session storage (Map of sessionId -> session state)
const sessions = new Map();

// Dashboard WebSocket clients
const dashboardClients = new Set();

// Message type counter for debugging
const messageTypeCounter = {};

// ============================================================================
// COLORED LOGGER UTILITY
// ============================================================================

const logger = {
  setup: (msg) => console.log(chalk.blue.bold('🔵 [SETUP]') + ' ' + chalk.blue(msg)),
  user: (msg) => console.log(chalk.green.bold('USER') + ' ' + chalk.green(msg)),
  llm: (msg) => console.log(chalk.cyan.bold('LLM') + ' ' + chalk.cyan(msg)),
  tts: (msg) => console.log(chalk.magenta.bold('TTS') + ' ' + chalk.magenta(msg)),
  latency: (msg) => console.log(chalk.yellow.bold('⏱️  [INTERACTION LATENCY]') + '\n   ' + chalk.yellow(msg)),
  interrupt: (msg) => console.log(chalk.red.bold('⚠️  [INTERRUPT]') + '\n   ' + chalk.red(msg)),
  error: (msg) => console.log(chalk.red.bold('❌ [ERROR]') + '\n   ' + chalk.red(msg)),
  handoff: (msg) => console.log(chalk.bgGreen.white.bold(' 📞 [HANDOFF] ') + ' ' + chalk.green(msg)),
  summary: (msg) => console.log(chalk.bgCyan.black(' 📊 CALL SUMMARY ') + ' ' + chalk.cyan(msg)),
  divider: () => console.log(chalk.gray('='.repeat(70)))
};

// ============================================================================
// DASHBOARD HELPERS
// ============================================================================

// Broadcast event to all dashboard clients
function broadcastToDashboard(event, data) {
  console.log(chalk.magenta(`[DASHBOARD] Broadcasting event: ${event} to ${dashboardClients.size} clients`));
  console.log(chalk.gray(`[DASHBOARD] Data:`, JSON.stringify(data, null, 2)));

  dashboardClients.forEach(client => {
    if (client.readyState === 1) { // OPEN
      client.send(JSON.stringify({ event, data }));
    }
  });
}

// ============================================================================
// HTTP ENDPOINTS (TwiML)
// ============================================================================

// Register static file serving for dashboard
fastify.register(fastifyStatic, {
  root: path.join(__dirname, 'public'),
  prefix: '/'
});

// Dashboard route
fastify.get('/dashboard', async (req, reply) => {
  return reply.sendFile('dashboard.html');
});

// Incoming call endpoint - Returns TwiML to start ConversationRelay
fastify.post('/incoming-call', async (req, reply) => {
  const callerPhone = req.body.From;

  // Lookup customer history to generate personalized greeting
  const allOrders = lookupExistingOrders(callerPhone);
  const activeOrders = allOrders.filter(o => o.status !== 'Completed');
  const customerName = allOrders.length > 0 ? allOrders[0].customer_name : null;

  // Generate dynamic welcome greeting
  const welcomeGreeting = getInitialGreeting(customerName, activeOrders);

  console.log(chalk.bgCyan.black(`\n📞 INCOMING CALL from ${callerPhone}`));
  if (customerName) {
    console.log(chalk.cyan(`   👤 Returning customer: ${customerName}`));
    if (activeOrders.length > 0) {
      console.log(chalk.cyan(`   📋 Active orders: ${activeOrders.length}`));
    }
  }
  console.log(chalk.cyan(`   🎤 Welcome greeting: "${welcomeGreeting}"\n`));

  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="/handoff">
    <ConversationRelay url="wss://${req.headers.host}/ws" dtmfDetection="false" intelligenceService="${process.env.INTELLIGENCE_SERVICE_SID}" transcriptionProvider="${useCase.twiml.transcriptionProvider}" speechModel="${useCase.twiml.speechModel}" ttsProvider="${useCase.twiml.ttsProvider}" voice="${useCase.twiml.voiceId}" language="${useCase.twiml.language}" interruptible="true" preemptible="true" reportInputDuringAgentSpeech="speech" debug="debugging tokens-played speaker-events" />
  </Connect>
</Response>`;

  console.log(chalk.bgYellow.black('📄 TwiML Response:'));
  console.log(chalk.yellow(twiml));
  console.log(chalk.yellow('Note: debug="debugging tokens-played speaker-events" is enabled\n'));

  reply.type('text/xml').send(twiml);
});

// Helper function to save work order to CSV
function saveWorkOrderToCSV(handoffData, phoneNumber) {
  try {
    const csvPath = 'work_orders.csv';

    // Read existing CSV
    const csv = fs.readFileSync(csvPath, 'utf8');
    let records = parse(csv, { columns: true });

    // Use standard fields for all scenarios
    const newTrade = handoffData.trade || 'General';
    const newIsEmergency = handoffData.is_emergency;
    const newSummary = handoffData.callSummary;
    const newStatus = 'Submitted';

    // Remove duplicate: same phone + same trade + same status
    records = records.filter(record => {
      if (record.phone_number !== phoneNumber) return true; // Different number - keep

      const sameTrade = record.trade === newTrade;
      const sameStatus = record.status === newStatus;

      if (sameTrade && sameStatus) {
        console.log(chalk.yellow(`   🗑️  Removing duplicate: ${record.work_order_id} (${record.trade}, ${record.status})`));
        return false; // Remove it
      }
      return true; // Keep it
    });

    // Generate new work order ID
    const existingIds = records.map(r => parseInt(r.work_order_id.replace('WO-', '')) || 0);
    const maxId = existingIds.length > 0 ? Math.max(...existingIds) : 0;
    const newWorkOrderId = `WO-${String(maxId + 1).padStart(3, '0')}`;

    // Add new work order
    const newRecord = {
      work_order_id: newWorkOrderId,
      phone_number: phoneNumber,
      customer_name: handoffData.customer_name || '',
      gender: handoffData.gender || 'male', // Default to 'male' if not provided
      property_address: handoffData.property_address || '',
      issue_summary: newSummary || 'Maintenance request',
      trade: newTrade,
      status: newStatus,
      emergency: newIsEmergency ? 'true' : 'false',
      created_at: new Date().toISOString(),
      last_agent_sid: ''
    };

    records.push(newRecord);

    // Write back to CSV
    const newCsv = stringify(records, { header: true });
    fs.writeFileSync(csvPath, newCsv);

    console.log(chalk.green(`   ✅ Work order ${newWorkOrderId} created and saved to CSV`));

    return newWorkOrderId; // Return the ID for task attributes
  } catch (error) {
    console.error(chalk.red(`   ❌ Error saving work order to CSV: ${error.message}`));
    return null;
  }
}

// Helper function to lookup existing orders for a phone number
// Validate work order record has all required fields
function validateWorkOrder(record, lineNumber) {
  const requiredFields = [
    'work_order_id',
    'phone_number',
    'customer_name',
    'gender',
    'property_address',
    'issue_summary',
    'trade',
    'status',
    'emergency',
    'created_at'
  ];

  const missingFields = requiredFields.filter(field => !record[field] || record[field].trim() === '');

  if (missingFields.length > 0) {
    console.warn(chalk.yellow(`   ⚠️  Line ${lineNumber}: Missing required fields: ${missingFields.join(', ')}`));
    console.warn(chalk.yellow(`      Work Order ID: ${record.work_order_id || 'N/A'}`));
    return false;
  }

  return true;
}

function lookupExistingOrders(phoneNumber) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    const records = parse(csv, { columns: true });

    // Validate and filter records
    let invalidCount = 0;
    const validRecords = records.filter((r, index) => {
      const isValid = validateWorkOrder(r, index + 2); // +2 for header and 0-indexing
      if (!isValid) invalidCount++;
      return isValid;
    });

    if (invalidCount > 0) {
      console.warn(chalk.yellow(`   ⚠️  Skipped ${invalidCount} invalid record(s) with missing required fields`));
    }

    // Find all orders for this phone number
    const orders = validRecords.filter(r => {
      const match = r.phone_number === phoneNumber;
      if (match) {
        console.log(chalk.green(`   ✓ Match found: ${r.work_order_id} (${r.customer_name})`));
      }
      return match;
    });

    if (orders.length === 0) {
      console.log(chalk.yellow(`   ⚠️  No orders found for ${phoneNumber}`));
    }

    return orders;
  } catch (error) {
    console.error(chalk.red(`   ❌ Error looking up orders: ${error.message}`));
    return [];
  }
}

// Auto-dispatch submitted orders when customer calls back and send SMS immediately
async function autoDispatchSubmittedOrder(workOrderId, customerPhone, customerName) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    const records = parse(csv, { columns: true });

    console.log(chalk.cyan(`\n🚀 Auto-dispatching work order: ${workOrderId}`));

    // Find and update the order
    let updated = false;
    let orderDetails = null;
    const updatedRecords = records.map(record => {
      if (record.work_order_id === workOrderId && record.status === 'Submitted') {
        console.log(chalk.yellow(`   📝 Updating status: Submitted → Dispatched`));
        record.status = 'Dispatched';
        record.dispatched_at = new Date().toISOString();
        orderDetails = record; // Save for SMS sending
        updated = true;
      }
      return record;
    });

    if (updated && orderDetails) {
      // Write back to CSV first
      const newCsv = stringify(updatedRecords, { header: true });
      fs.writeFileSync(csvPath, newCsv);
      console.log(chalk.green(`   ✅ Work order ${workOrderId} dispatched successfully`));

      // Send SMS immediately after dispatch
      console.log(chalk.cyan(`   📲 Sending dispatch SMS to ${customerName} (${customerPhone})...`));

      try {
        const result = await smsHandler.sendDispatchNotificationViaInteractions(
          customerPhone,
          customerName,
          orderDetails.technician_name || 'Adam',
          workOrderId,
          orderDetails.last_agent_sid || 'WK9cb266c2bc5d0c202689f828577e53d1'
        );

        if (result.success) {
          console.log(chalk.green(`   ✅ Dispatch SMS sent successfully`));
          console.log(chalk.green(`      Interaction: ${result.interactionSid}`));

          // Mark SMS as sent in CSV
          markDispatchSmsSent(workOrderId);
        } else {
          console.log(chalk.red(`   ❌ Failed to send dispatch SMS: ${result.error}`));
        }
      } catch (smsError) {
        console.error(chalk.red(`   ❌ Error sending dispatch SMS: ${smsError.message}`));
        // Don't fail the dispatch if SMS fails
      }

      return true;
    } else {
      console.log(chalk.yellow(`   ⚠️  Work order ${workOrderId} not found or not in Submitted status`));
      return false;
    }
  } catch (error) {
    console.error(chalk.red(`   ❌ Error auto-dispatching order: ${error.message}`));
    return false;
  }
}

// Check if dispatch SMS was already sent (to avoid duplicates)
function wasDispatchSmsSent(workOrderId) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    const records = parse(csv, { columns: true });

    const order = records.find(r => r.work_order_id === workOrderId);
    return order && order.dispatched_sms_sent === 'Yes';
  } catch (error) {
    console.error(chalk.red(`   ❌ Error checking SMS status: ${error.message}`));
    return false; // Assume not sent if error (will attempt to send)
  }
}

// Get fresh work order details from CSV
function getWorkOrderDetails(workOrderId) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    const records = parse(csv, { columns: true });

    return records.find(r => r.work_order_id === workOrderId);
  } catch (error) {
    console.error(chalk.red(`   ❌ Error fetching work order: ${error.message}`));
    return null;
  }
}

// Mark dispatch SMS as sent in CSV
function markDispatchSmsSent(workOrderId) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    const records = parse(csv, { columns: true });

    const updatedRecords = records.map(r => {
      if (r.work_order_id === workOrderId) {
        r.dispatched_sms_sent = 'Yes';
      }
      return r;
    });

    const newCsv = stringify(updatedRecords, { header: true });
    fs.writeFileSync(csvPath, newCsv);
    return true;
  } catch (error) {
    console.error(chalk.red(`   ❌ Error marking SMS as sent: ${error.message}`));
    return false;
  }
}

// Helper function to extract initial greeting from system prompt
function getInitialGreeting(customerName, activeOrders) {
  // Case 1: No name, no active orders - standard greeting from TwiML
  if (!customerName && activeOrders.length === 0) {
    return useCase.twiml.welcomeGreeting;
  }

  // Case 2: Has name but NO active orders - personalized greeting
  if (customerName && activeOrders.length === 0) {
    return `Thank you for calling, ${customerName}. How can I help you with your property today?`;
  }

  // Case 3: Has name AND active orders - existing work order greeting
  const order = activeOrders[0];
  return `Thank you for calling, ${customerName}. Are you calling about your existing maintenance issue about ${order.trade}?`;
}

// Helper function to build dynamic system prompt based on customer history
function buildSystemPrompt(customerName, activeOrders, allOrders) {
  const basePrompt = useCase.systemPrompt;

  // Case 1: No name, no active orders - standard greeting
  if (!customerName && activeOrders.length === 0) {
    return basePrompt;
  }

  // Case 2: Has name but NO active orders - personalized greeting with address from history
  if (customerName && activeOrders.length === 0) {
    // Get address from most recent order (even if completed)
    const mostRecentOrder = allOrders[0]; // allOrders already sorted by date
    const knownAddress = mostRecentOrder ? mostRecentOrder.property_address : null;

    let personalizedGreeting = `
IMPORTANT: This is a returning customer with past work order history.
- Customer Name: ${customerName}`;

    // Add address if available from order history
    if (knownAddress) {
      personalizedGreeting += `
- Property Address: ${knownAddress}`;
    }

    personalizedGreeting += `

Start by greeting them warmly: "Thank you for calling, ${customerName}. How can I help you with your property today?"

Then proceed with normal intake for their new issue.`;

    // Adjust instruction based on whether we have address
    if (knownAddress) {
      personalizedGreeting += `
IMPORTANT: DO NOT ask for their name or address - you already have them from their past orders: ${customerName} at ${knownAddress}.`;
    } else {
      personalizedGreeting += `
IMPORTANT: DO NOT ask for their name - you already know it (${customerName}). You may need to ask for their property address.`;
    }

    personalizedGreeting += `

${basePrompt}
`;

    return personalizedGreeting;
  }

  // Case 3: Has name AND active orders - full personalized greeting
  const order = activeOrders[0]; // Use most recent active order

  // Check if SMS was already sent (to adjust wording)
  const smsAlreadySent = order.dispatched_sms_sent === 'Yes';
  const smsWording = smsAlreadySent
    ? "You should have received an SMS with the technician's details."
    : "You'll receive an SMS with their details shortly.";

  const personalizedGreeting = `
IMPORTANT: This caller has an existing work order with ALL details already on file:
- Customer Name: ${customerName}
- Property Address: ${order.property_address}
- Work Order ID: ${order.work_order_id}
- Trade: ${order.trade}
- Status: ${order.status}
- Issue: ${order.issue_summary}

Start by greeting them: "Thank you for calling, ${customerName}. Are you calling about your existing maintenance issue about ${order.trade}?"

If they ONLY want to check on existing order (YES):
- Check the status: ${order.status}
- If "Dispatched": Say naturally "Good news - a technician has been dispatched and should be on the way soon. ${smsWording} Is there anything else I can help you with?"
  - IMPORTANT: Sound like a human - DO NOT mention work order numbers or say "currently marked as dispatched"
  - If customer wants to speak to an agent: Say "Let me connect you to someone who can help" and trigger handoff immediately.
  - CRITICAL: DO NOT collect any details - you already have ALL information.
  - If they previously called when status was "Submitted", you can say "I've just dispatched a technician for you" to acknowledge the update.
- If "Submitted": This should not happen (orders are auto-dispatched), but if it does: Say "Your ${order.trade} request is being processed. Let me connect you to someone who can schedule it." Then trigger handoff.
- CRITICAL: DO NOT ask for name or address - you already have them from their existing order.

If they mention a NEW issue (different from the existing ${order.trade} issue):
- DO NOT re-acknowledge the existing order - you already told them the technician is coming
- Immediately collect details about the NEW issue:
  1. Ask: "What's the new issue you're experiencing?"
  2. Identify trade category (Plumbing/Electrical/HVAC/General)
  3. Check if emergency
  4. Get brief summary
- CRITICAL: DO NOT ask for their name or address - you already have them: ${customerName} at ${order.property_address}
- ONLY after collecting NEW issue details (trade, emergency, summary), then handoff:
  "Got it, I have [new trade] issue - [brief summary]. I'll connect you to someone who can schedule that. Please stay on the line."

If they say NO or only mention a different issue:
- Proceed with normal new work order intake
- Ask about the new issue, collect trade, emergency, summary
- CRITICAL: DO NOT ask for their name or address - you already have them: ${customerName} at ${order.property_address}

${basePrompt}
`;

  return personalizedGreeting;
}

// Handoff endpoint - Called when ConversationRelay ends, enqueues to Flex
fastify.post('/handoff', async (req, reply) => {
  console.log(chalk.magenta('\n' + '='.repeat(80)));
  console.log(chalk.magenta.bold('📞 [HANDOFF WEBHOOK] Received from Twilio ConversationRelay'));
  console.log(chalk.magenta('='.repeat(80)));

  console.log(chalk.cyan('\n🔍 Raw Request Body:'));
  console.log(chalk.gray(JSON.stringify(req.body, null, 2)));

  // Parse handoff data
  const handoffDataString = req.body.HandoffData;
  console.log(chalk.cyan('\n📦 Raw HandoffData String:'));
  console.log(chalk.gray(handoffDataString || '(empty)'));

  const handoffData = handoffDataString ? JSON.parse(handoffDataString) : {};
  console.log(chalk.cyan('\n📋 Parsed Handoff Data:'));
  console.log(chalk.gray(JSON.stringify(handoffData, null, 2)));

  // If this is a NEW work order, save to CSV
  let workOrderId = handoffData.work_order_id; // For existing orders
  if (handoffData.work_order_status === 'new' && handoffData.customer_name && handoffData.property_address) {
    workOrderId = saveWorkOrderToCSV(handoffData, req.body.From);
    console.log(chalk.green(`   ✅ New work order created in CSV: ${workOrderId}`));
  }

  // Build task attributes - match workflow expectations
  const taskAttributes = {
    name: handoffData.customer_name || req.body.From || "Unknown Caller",
    work_order_status: handoffData.work_order_status, // "new" or "existing" - for workflow routing
    work_order_id: workOrderId, // Critical for webhook to identify which CSV row to update
    client_brand: handoffData.client_name || "Invitation Homes", // For workflow team routing
    caller_number: handoffData.caller_number || req.body.From,
    customer_name: handoffData.customer_name,
    property_address: handoffData.property_address,
    callSummary: handoffData.callSummary,
    sentiment: handoffData.sentiment || "neutral",
    trade: handoffData.trade,
    is_emergency: handoffData.is_emergency,
    status: handoffData.status,
    issue_summary: handoffData.issue_summary, // For existing orders
    last_agent_sid: handoffData.last_agent_sid, // For known agent routing - workflow checks "sid == task.last_agent_sid"
    from: req.body.From,
    to: req.body.To,
    callSid: req.body.CallSid,
    type: "voice",
    direction: "inbound"
  };

  console.log(chalk.cyan('\n📝 Task Attributes BEFORE cleanup:'));
  console.log(chalk.gray(JSON.stringify(taskAttributes, null, 2)));

  // Remove undefined/null/empty string values
  Object.keys(taskAttributes).forEach(key => {
    const value = taskAttributes[key];
    if (value === undefined || value === null || value === '') {
      console.log(chalk.yellow(`   ⚠️  Removing ${key}: "${value}"`));
      delete taskAttributes[key];
    }
  });

  console.log(chalk.cyan('\n📝 Task Attributes AFTER cleanup:'));
  console.log(chalk.gray(JSON.stringify(taskAttributes, null, 2)));

  // Build TwiML response
  const twilio = require('twilio');
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const response = new VoiceResponse();

  console.log(chalk.cyan('\n🎯 Enqueuing to Flex:'));
  console.log(chalk.gray(`   Workflow SID: ${process.env.FLEX_WORKFLOW_SID}`));

  // Don't add TTS here - AI already said transfer message in ElevenLabs voice
  // Just enqueue directly to Flex with hold music
  response.enqueue({
    workflowSid: process.env.FLEX_WORKFLOW_SID,
    waitUrl: 'http://twimlets.com/holdmusic?Bucket=com.twilio.music.classical'
  }).task({}, JSON.stringify(taskAttributes));

  const twiml = response.toString();
  console.log(chalk.cyan('\n📤 TwiML Response:'));
  console.log(chalk.gray(twiml));

  console.log(chalk.green('\n✅ Handoff complete - task enqueued to Flex'));
  console.log(chalk.yellow('⚠️  If task doesn\'t appear in Flex, check:'));
  console.log(chalk.yellow('   1. Workflow filters - may be rejecting the task'));
  console.log(chalk.yellow('   2. Worker availability - must be online and available'));
  console.log(chalk.yellow('   3. Queue configuration - task must match a queue'));
  console.log(chalk.yellow(`   4. Task Console: https://console.twilio.com/us1/develop/taskrouter/workspaces/${process.env.FLEX_WORKSPACE_SID}/tasks`));
  console.log(chalk.magenta('='.repeat(80) + '\n'));

  // Fetch Intelligence analysis after handoff (async, don't block response)
  const callSid = req.body.CallSid;
  if (callSid && process.env.INTELLIGENCE_SERVICE_SID) {
    fetchIntelligenceForCall(callSid).catch(err => {
      console.error(chalk.red(`   ❌ Failed to fetch Intelligence: ${err.message}`));
    });
  }

  return reply.type('text/xml').send(twiml);
});

// SMS Receiving Webhook - Handle customer SMS responses
fastify.post('/incoming-sms', async (req, reply) => {
  console.log(chalk.magenta('\n' + '='.repeat(80)));
  console.log(chalk.magenta.bold('📱 [INCOMING SMS] Received from customer'));
  console.log(chalk.magenta('='.repeat(80)));

  const { Body: messageBody, From: fromPhone, To: toPhone, MessageSid } = req.body;

  console.log(chalk.cyan(`   From: ${fromPhone}`));
  console.log(chalk.cyan(`   Message: "${messageBody}"`));
  console.log(chalk.cyan(`   MessageSid: ${MessageSid}`));

  // Create Flex Interaction from SMS (Conversations API + TaskRouter)
  const result = await smsHandler.createFlexInteractionFromSMS(messageBody, fromPhone, toPhone);

  if (result && result.success) {
    console.log(chalk.green(`   ✅ SMS routed via Flex Interactions`));
    console.log(chalk.green(`      Interaction: ${result.interaction.sid}`));
    console.log(chalk.green(`      Conversation: ${result.conversationSid}`));
  } else {
    console.log(chalk.yellow(`   ⚠️  Could not create Flex interaction - no matching work order`));
  }

  // Respond with empty TwiML (no auto-reply)
  const twilio = require('twilio');
  const response = new twilio.twiml.MessagingResponse();

  reply.type('text/xml').send(response.toString());
  console.log(chalk.magenta('='.repeat(80) + '\n'));
});

// TaskRouter Event Callback - Captures worker SID when task is accepted
fastify.post('/taskrouter-event', async (req, reply) => {
  console.log(chalk.magenta('\n' + '='.repeat(80)));
  console.log(chalk.magenta.bold('📞 [TASKROUTER EVENT] Received callback'));
  console.log(chalk.magenta('='.repeat(80)));

  const eventType = req.body.EventType;
  console.log(chalk.cyan(`   EventType: ${eventType}`));

  // Log full payload for debugging
  if (eventType !== 'task.created') {
    console.log(chalk.gray(JSON.stringify(req.body, null, 2)));
  }

  // Handle reservation.accepted events
  if (eventType === 'reservation.accepted') {
    const workerSid = req.body.WorkerSid;
    const taskAttributesString = req.body.TaskAttributes;

    try {
      const taskAttributes = JSON.parse(taskAttributesString);
      const workOrderId = taskAttributes.work_order_id;

      if (workOrderId) {
        console.log(chalk.cyan(`   Worker ${workerSid} accepted work order ${workOrderId}`));
        updateWorkOrderWithAgent(workOrderId, workerSid);
      } else {
        console.log(chalk.yellow(`   ⚠️  No work_order_id in task attributes`));
      }
    } catch (error) {
      console.error(chalk.red(`   ❌ Error parsing task attributes: ${error.message}`));
    }
  }

  // Handle task.completed events - Trigger SMS notification
  if (eventType === 'task.completed') {
    const taskAttributesString = req.body.TaskAttributes;

    try {
      const taskAttributes = JSON.parse(taskAttributesString);
      const workOrderId = taskAttributes.work_order_id;
      const workOrderStatus = taskAttributes.work_order_status;
      const taskType = taskAttributes.type || 'voice';

      // Only send SMS for EXISTING voice orders (not new ones, not SMS tasks)
      if (workOrderId && workOrderStatus === 'existing' && taskType === 'voice') {
        console.log(chalk.green(`   ✅ Task completed for existing order: ${workOrderId}`));

        // Update CSV status to "Dispatched"
        const updated = updateWorkOrderStatus(workOrderId, 'Dispatched');

        if (updated) {
          // Send SMS notification via Flex Interactions API
          const phoneNumber = taskAttributes.caller_number;
          const customerName = taskAttributes.customer_name;
          const lastAgentSid = taskAttributes.last_agent_sid;

          if (phoneNumber && lastAgentSid) {
            console.log(chalk.cyan(`   📱 Sending dispatch SMS to ${customerName} (${phoneNumber})...`));

            const result = await smsHandler.sendDispatchNotificationViaInteractions(
              phoneNumber,
              customerName,
              'Adam', // Technician name - could be dynamic
              workOrderId,
              lastAgentSid
            );

            if (result.success) {
              console.log(chalk.green(`   ✅ Dispatch SMS created as Flex interaction`));
              console.log(chalk.green(`      Interaction: ${result.interactionSid}`));
            }
          } else {
            console.log(chalk.yellow(`   ⚠️  Missing phone number or last_agent_sid in task attributes`));
          }
        }
      } else {
        console.log(chalk.gray(`   ℹ️  Task completed but not triggering SMS (status=${workOrderStatus}, type=${taskType})`));
      }
    } catch (error) {
      console.error(chalk.red(`   ❌ Error handling task.completed: ${error.message}`));
    }
  }

  // Must respond within 5 seconds
  reply.status(200).send({ success: true });
});

// ============================================================================
// CONVERSATIONAL INTELLIGENCE WEBHOOK
// ============================================================================

// Intelligence webhook - Called when Intelligence analysis completes
// Payload format: { eventType, callSid, intelligenceServiceSid, transcriptUrl, timestamp }
fastify.post('/intelligence-event', async (req, reply) => {
  console.log(chalk.magenta('\n' + '='.repeat(80)));
  console.log(chalk.magenta.bold('📊 [INTELLIGENCE] Conversational Intelligence Event Received'));
  console.log(chalk.magenta('='.repeat(80)));

  const eventType = req.body.eventType;
  const callSid = req.body.callSid;
  const transcriptUrl = req.body.transcriptUrl;
  const intelligenceServiceSid = req.body.intelligenceServiceSid;
  const timestamp = req.body.timestamp;

  // Extract transcript SID from URL
  // URL format: https://intelligence.twilio.com/transcripts/GTxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
  const transcriptSid = transcriptUrl ? transcriptUrl.split('/').pop() : null;

  console.log(chalk.cyan(`   Event Type: ${eventType}`));
  console.log(chalk.cyan(`   Call SID: ${callSid}`));
  console.log(chalk.cyan(`   Transcript SID: ${transcriptSid}`));
  console.log(chalk.cyan(`   Intelligence Service SID: ${intelligenceServiceSid}`));
  console.log(chalk.cyan(`   Timestamp: ${timestamp}`));

  // Handle transcription completed event
  if (eventType === 'transcriptionCompleted') {
    console.log(chalk.green(`   ✅ Transcription completed, fetching operator analysis...`));

    // Fetch full Intelligence analysis
    try {
      const analysis = await fetchIntelligenceAnalysis(transcriptSid);

      console.log(chalk.cyan(`   💭 Sentiment: ${analysis.sentiment_label}`));

      if (analysis.unified_scoring) {
        console.log(chalk.cyan(`   📊 AI Scorecard: ${analysis.unified_scoring.ai_scorecard?.percentage_score}%`));
        console.log(chalk.cyan(`   📋 Call Outcome: ${analysis.unified_scoring.call_metadata?.call_outcome}`));
        console.log(chalk.cyan(`   🎯 Intent: ${analysis.unified_scoring.call_metadata?.intent}`));
      }

      if (analysis.conversation_summary) {
        console.log(chalk.cyan(`   📝 Summary: ${analysis.conversation_summary.substring(0, 100)}...`));
      }

      // Broadcast to dashboard
      broadcastToDashboard('intelligence-analysis', {
        callSid: callSid,
        transcriptSid: transcriptSid,
        analysis: analysis,
        timestamp: Date.now()
      });

      console.log(chalk.green(`   ✅ Intelligence analysis broadcast to dashboard`));
    } catch (error) {
      console.error(chalk.red(`   ❌ Failed to fetch Intelligence analysis: ${error.message}`));
    }
  }

  reply.status(200).send({ success: true });
});

// Fetch Intelligence analysis for a call (by CallSid) - used after handoff
async function fetchIntelligenceForCall(callSid) {
  console.log(chalk.magenta(`\n📊 [INTELLIGENCE] Fetching analysis for call: ${callSid}`));

  // Wait 10 seconds for Intelligence to process the transcript
  await new Promise(resolve => setTimeout(resolve, 10000));

  const twilio = require('twilio');
  const client = twilio(
    process.env.TWILIO_ACCOUNT_SID,
    process.env.TWILIO_AUTH_TOKEN
  );

  try {
    // Find transcript by call SID - customerKey should contain the call SID for ConversationRelay
    const transcripts = await client.intelligence.v2.transcripts.list({
      serviceSid: process.env.INTELLIGENCE_SERVICE_SID,
      limit: 50
    });

    console.log(chalk.cyan(`   Found ${transcripts.length} recent transcripts`));

    // Find the transcript for this call by checking customerKey or recent creation time
    const transcript = transcripts.find(t => {
      // For ConversationRelay, customerKey contains the call SID
      if (t.customerKey && t.customerKey.includes(callSid)) {
        console.log(chalk.green(`   ✓ Matched by customerKey: ${t.customerKey}`));
        return true;
      }

      // Also check if transcript was created very recently (within last 60 seconds) and source is ConversationRelay
      const transcriptDate = new Date(t.dateCreated);
      const now = new Date();
      const ageInSeconds = (now - transcriptDate) / 1000;

      if (ageInSeconds < 60 && t.channel?.media_properties?.source === 'ConversationRelay') {
        console.log(chalk.green(`   ✓ Matched by recent ConversationRelay transcript (${Math.round(ageInSeconds)}s old)`));
        return true;
      }

      return false;
    });

    if (!transcript) {
      console.log(chalk.yellow(`   ⚠️  No transcript found for call ${callSid} yet`));
      console.log(chalk.gray(`   Checked ${transcripts.length} transcripts, none matched`));
      // Try again in 10 seconds (max 3 retries)
      if (!fetchIntelligenceForCall._retries) fetchIntelligenceForCall._retries = {};
      const retryCount = (fetchIntelligenceForCall._retries[callSid] || 0) + 1;

      if (retryCount <= 3) {
        console.log(chalk.cyan(`   ⏳ Will retry in 10 seconds (attempt ${retryCount}/3)`));
        fetchIntelligenceForCall._retries[callSid] = retryCount;
        setTimeout(() => fetchIntelligenceForCall(callSid), 10000);
      } else {
        console.log(chalk.red(`   ❌ Gave up after 3 retries for call ${callSid}`));
        delete fetchIntelligenceForCall._retries[callSid];
      }
      return;
    }

    console.log(chalk.green(`   ✅ Found transcript: ${transcript.sid}`));
    delete fetchIntelligenceForCall._retries?.[callSid]; // Clear retry counter

    // Fetch the full analysis
    const analysis = await fetchIntelligenceAnalysis(transcript.sid);

    // Broadcast to dashboard
    broadcastToDashboard('intelligence-analysis', {
      callSid: callSid,
      transcriptSid: transcript.sid,
      analysis: analysis,
      timestamp: Date.now()
    });

    console.log(chalk.green(`   ✅ Intelligence analysis broadcast to dashboard`));
  } catch (error) {
    console.error(chalk.red(`   ❌ Error fetching Intelligence: ${error.message}`));
  }
}

// Helper function to fetch Intelligence analysis from Twilio API
// Reference: https://www.twilio.com/docs/conversational-intelligence/api/transcript-operator-results-subresource
async function fetchIntelligenceAnalysis(transcriptSid) {
  const twilio = require('twilio');
  const client = twilio(
    process.env.TWILIO_ACCOUNT_SID,
    process.env.TWILIO_AUTH_TOKEN
  );

  try {
    // Fetch operator transcript
    const transcript = await client.intelligence.v2
      .transcripts(transcriptSid)
      .fetch();

    // Fetch operator results using the correct API endpoint
    // GET https://intelligence.twilio.com/v2/Transcripts/{TranscriptSid}/OperatorResults
    const operatorResults = await client.intelligence.v2
      .transcripts(transcriptSid)
      .operatorResults
      .list();

    // Parse operator results to extract various insights
    let sentimentLabel = 'neutral';
    let conversationSummary = '';
    let unifiedScoring = null;
    let recordingDisclosure = null;

    operatorResults.forEach(result => {
      // extractResults might already be an object or a JSON string
      let extractResults = result.extractResults;
      if (extractResults && typeof extractResults === 'string') {
        try {
          extractResults = JSON.parse(extractResults);
        } catch (e) {
          console.error(chalk.red(`   ❌ Failed to parse extractResults: ${e.message}`));
          extractResults = null;
        }
      }

      // Sentiment analysis - operatorType is "conversation-classify"
      if (result.operatorType === 'conversation-classify' && result.predictedLabel) {
        sentimentLabel = result.predictedLabel;
      }

      // Conversation summary - operatorType is "text-generation"
      if (result.operatorType === 'text-generation' && result.textGenerationResults) {
        conversationSummary = result.textGenerationResults.result || '';
      }

      // Unified Scoring Operator - operatorType is "json", check by name
      if (result.operatorType === 'json' && result.name && result.name.includes('Unified Scoring') && result.jsonResults) {
        unifiedScoring = result.jsonResults;
      }

      // Recording disclosure detection - operatorType is "extract"
      if (result.operatorType === 'extract' && result.name && result.name.includes('RecordingDisclosure') && extractResults) {
        recordingDisclosure = extractResults;
      }
    });

    return {
      transcript_sid: transcriptSid,
      sentiment_label: sentimentLabel,
      conversation_summary: conversationSummary,
      unified_scoring: unifiedScoring,
      recording_disclosure: recordingDisclosure,
      duration: transcript.mediaProperties?.duration || 0,
      channel_count: transcript.channelCount || 1,
      raw_data: {
        transcript: transcript,
        operator_results: operatorResults
      }
    };
  } catch (error) {
    console.error(chalk.red(`Failed to fetch Intelligence data: ${error.message}`));
    throw error;
  }
}

// ============================================================================
// WORK ORDER API ENDPOINTS - For Flex Plugin
// ============================================================================

// Get all work orders for a phone number
fastify.get('/api/workorders/by-phone/:phone', async (req, reply) => {
  const { phone } = req.params;

  console.log(chalk.cyan(`\n📋 [API] Fetching work orders for phone: ${phone}`));

  try {
    const workOrders = lookupExistingOrders(phone);
    console.log(chalk.green(`   ✅ Found ${workOrders.length} work order(s)`));

    return reply.status(200).send({
      success: true,
      data: workOrders
    });
  } catch (error) {
    console.error(chalk.red(`   ❌ Error fetching work orders: ${error.message}`));
    return reply.status(500).send({
      success: false,
      error: error.message
    });
  }
});

// Get single work order by ID
fastify.get('/api/workorders/:id', async (req, reply) => {
  const { id } = req.params;

  console.log(chalk.cyan(`\n📋 [API] Fetching work order: ${id}`));

  try {
    const csv = fs.readFileSync('work_orders.csv', 'utf8');
    const records = parse(csv, { columns: true });

    const workOrder = records.find(r => r.work_order_id === id);

    if (workOrder) {
      console.log(chalk.green(`   ✅ Found work order: ${id}`));
      return reply.status(200).send({
        success: true,
        data: workOrder
      });
    } else {
      console.log(chalk.yellow(`   ⚠️  Work order not found: ${id}`));
      return reply.status(404).send({
        success: false,
        error: 'Work order not found'
      });
    }
  } catch (error) {
    console.error(chalk.red(`   ❌ Error fetching work order: ${error.message}`));
    return reply.status(500).send({
      success: false,
      error: error.message
    });
  }
});

// ============================================================================
// TEST ENDPOINT - Simulate dashboard events for testing
// ============================================================================
fastify.post('/test/dashboard-event', async (req, reply) => {
  const { scenario } = req.body;

  console.log(chalk.cyan(`\n🧪 [TEST] Simulating dashboard scenario: ${scenario}`));

  if (scenario === 'existing-order') {
    // Simulate Ishita calling about existing order WO-006

    // 1. Session start
    setTimeout(() => {
      broadcastToDashboard('session-start', {
        sessionId: 'test-session-123',
        callerPhone: '+16179093415',
        callSid: 'CA-test-123',
        timestamp: Date.now()
      });
    }, 100);

    // 2. System greeting
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'system',
        text: 'Thank you for calling, Ishita. Are you calling about your existing maintenance issue about Plumbing?',
        timestamp: Date.now()
      });
    }, 500);

    // 3. Pre-populate customer name
    setTimeout(() => {
      broadcastToDashboard('collected-data', {
        customer_name: 'Ishita',
        timestamp: Date.now()
      });
    }, 1000);

    // 4. AI speaks
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'Thank you for calling, Ishita. Are you calling about your existing maintenance issue about Plumbing?',
        timestamp: Date.now()
      });
    }, 2000);

    // 5. User responds with BOTH status check AND new issue
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'user',
        text: 'Yes, I wanted to check on the status, and I also have a new electrical issue - some lights are flickering.',
        timestamp: Date.now()
      });
    }, 3500);

    // 6. AI acknowledges both issues
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'I understand - your Plumbing request is currently Submitted and awaiting assignment. Let me also collect details about your new electrical issue.',
        timestamp: Date.now()
      });
    }, 5000);

    // 7. AI asks for more details
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'You mentioned flickering lights. Is this at the same property address - 1846 Briar Vista Way?',
        timestamp: Date.now()
      });
    }, 6500);

    // 8. User confirms
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'user',
        text: 'Yes, same address.',
        timestamp: Date.now()
      });
    }, 8000);

    // 9. AI confirms and prepares handoff
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'Got it. I have your existing Plumbing work order on file, and a new Electrical issue - flickering lights. Let me connect you to an agent who can help with both.',
        timestamp: Date.now()
      });
    }, 9000);

    // 7. Update intake form
    setTimeout(() => {
      broadcastToDashboard('collected-data', {
        customer_name: 'Ishita',
        phone_number: '+16179093415',
        property_address: '1846 Briar Vista Way, Atlanta, Georgia, 30004',
        intent: 'existing',
        trade: 'Plumbing',
        work_order_id: 'WO-006',
        status: 'Submitted',
        is_emergency: false,
        issue_summary: 'Bathroom leak repair',
        summary: 'Checking on existing plumbing emergency repair',
        timestamp: Date.now()
      });
    }, 6000);
  } else if (scenario === 'new-order') {
    // Simulate new customer Mike Davis with plumbing issue

    // 1. Session start
    setTimeout(() => {
      broadcastToDashboard('session-start', {
        sessionId: 'test-new-order-456',
        callerPhone: '+15551112222',
        callSid: 'CA-test-new',
        timestamp: Date.now()
      });
    }, 100);

    // 2. System greeting
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'system',
        text: 'Thank you for calling Invitation Homes maintenance. I\'m Aiden, your virtual assistant. How can I help you with your property today?',
        timestamp: Date.now()
      });
    }, 500);

    // 3. AI speaks
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'Thank you for calling Invitation Homes maintenance. I\'m Aiden, your virtual assistant. How can I help you with your property today?',
        timestamp: Date.now()
      });
    }, 1500);

    // 4. User describes issue
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'user',
        text: 'Hi, I have a water leak in my kitchen sink.',
        timestamp: Date.now()
      });
    }, 3000);

    // 5. AI asks for name
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'I understand you have a water leak. May I have your name please?',
        timestamp: Date.now()
      });
    }, 4000);

    // 6. Customer provides name
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'user',
        text: 'Mike Davis',
        timestamp: Date.now()
      });
    }, 5000);

    // 7. Update with name and intent
    setTimeout(() => {
      broadcastToDashboard('collected-data', {
        customer_name: 'Mike Davis',
        intent: 'new',
        timestamp: Date.now()
      });
    }, 5500);

    // 8. AI asks for address
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'Thank you Mike. What is the property address?',
        timestamp: Date.now()
      });
    }, 6000);

    // 9. Customer provides address
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'user',
        text: '123 Main Street, Boston, Massachusetts, 02108',
        timestamp: Date.now()
      });
    }, 7000);

    // 10. Update with address and trade
    setTimeout(() => {
      broadcastToDashboard('collected-data', {
        customer_name: 'Mike Davis',
        property_address: '123 Main Street, Boston, Massachusetts, 02108',
        intent: 'new',
        trade: 'Plumbing',
        is_emergency: false,
        timestamp: Date.now()
      });
    }, 7500);

    // 11. AI confirms and prepares to connect
    setTimeout(() => {
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: 'Got it, Mike. I have a Plumbing issue at your property - water leak in kitchen. Let me connect you to a specialist.',
        timestamp: Date.now()
      });
    }, 8000);

    // 12. Final update with complete data
    setTimeout(() => {
      broadcastToDashboard('collected-data', {
        customer_name: 'Mike Davis',
        property_address: '123 Main Street, Boston, Massachusetts, 02108',
        intent: 'new',
        trade: 'Plumbing',
        is_emergency: false,
        summary: 'Water leak in kitchen sink',
        timestamp: Date.now()
      });
    }, 8500);

    // 13. Simulate handoff (matching exact ConversationRelay handoff format)
    setTimeout(() => {
      const handoffData = {
        client_name: 'Invitation Homes',
        caller_number: '+15551112222',
        customer_name: 'Mike Davis',
        property_address: '123 Main Street, Boston, Massachusetts, 02108',
        intent: 'new',
        callSummary: 'Customer Mike Davis reporting water leak in kitchen sink - Plumbing issue at 123 Main Street, Boston, MA',
        sentiment: 'neutral',
        trade: 'Plumbing',
        is_emergency: false
      };

      broadcastToDashboard('handoff-data', {
        handoffData: handoffData,
        timestamp: Date.now()
      });
    }, 9500);

    // 14. Simulate latency metrics
    setTimeout(() => {
      broadcastToDashboard('latency-summary', {
        sessionId: 'test-new-order-456',
        callSid: 'CA-test-new',
        totalInteractions: 5,
        avgSTT: 245,
        avgLLM: 890,
        avgTTS: 320,
        avgCallLatency: 1455,
        totalDuration: 85000,
        interactions: [
          { llm: 920, tts: 310 },
          { llm: 850, tts: 330 },
          { llm: 880, tts: 315 },
          { llm: 910, tts: 325 },
          { llm: 890, tts: 320 }
        ],
        handoffData: null,
        timestamp: Date.now()
      });
    }, 10000);

    // 15. Simulate Intelligence analysis (appears 5 seconds after call ends)
    setTimeout(() => {
      console.log(chalk.magenta('\n📊 [TEST] Simulating Intelligence analysis...'));
      broadcastToDashboard('intelligence-analysis', {
        callSid: 'CA-test-new',
        transcriptSid: 'GT-test-transcript-123',
        analysis: {
          transcript_sid: 'GT-test-transcript-123',
          sentiment_label: 'neutral',
          conversation_summary: 'Customer Mike Davis reported a water leak in the kitchen sink at 123 Main Street, Boston, MA. The issue was classified as a non-emergency plumbing request. The customer provided all necessary details and was successfully connected to a specialist.',
          unified_scoring: {
            ai_scorecard: {
              percentage_score: 85,
              greeting: 9,
              intelligence: 8,
              interaction_quality: 9,
              outcome_success: 9,
              data_integrity: 8,
              loop_detection: 7
            },
            call_metadata: {
              agent_name: 'Aiden',
              agent_type: 'AI',
              call_outcome: 'successful_handoff',
              intent: 'new_maintenance_request',
              property_name: '123 Main Street, Boston, MA',
              loop_detected: false
            },
            pii_info: {
              first_name: 'Mike',
              last_name: 'Davis',
              phone: '+15551112222',
              email: null,
              property_address: '123 Main Street, Boston, Massachusetts, 02108'
            },
            justification: 'The AI assistant successfully greeted the customer, gathered all required information (name, address, issue type), correctly identified the trade category (Plumbing), and smoothly transitioned to agent handoff. The conversation was efficient with no loops or confusion. Data collection was complete and accurate.'
          },
          recording_disclosure: null,
          duration: 85,
          channel_count: 1
        },
        timestamp: Date.now()
      });
      console.log(chalk.green('   ✅ Simulated Intelligence analysis broadcast to dashboard'));
    }, 15000);
  }

  reply.send({ success: true, message: `Simulating ${scenario}` });
});

// Test endpoint - Generic test event broadcast
fastify.post('/test/intent-switch', async (req, reply) => {
  const { event, data } = req.body;
  console.log(chalk.cyan(`\n🔄 [TEST] Broadcasting event: ${event}`));

  broadcastToDashboard(event || 'collected-data', data);

  reply.send({ success: true });
});

// Test endpoint - Manually fetch Intelligence for a transcript
fastify.post('/test/fetch-intelligence', async (req, reply) => {
  const { transcriptSid } = req.body;

  console.log(chalk.cyan(`\n🧪 [TEST] Manually fetching Intelligence for transcript: ${transcriptSid}`));

  try {
    const analysis = await fetchIntelligenceAnalysis(transcriptSid);

    // Broadcast to dashboard
    broadcastToDashboard('intelligence-analysis', {
      callSid: 'TEST-MANUAL',
      transcriptSid: transcriptSid,
      analysis: analysis,
      timestamp: Date.now()
    });

    console.log(chalk.green(`   ✅ Intelligence analysis broadcast to dashboard`));
    reply.send({ success: true, analysis });
  } catch (error) {
    console.error(chalk.red(`   ❌ Failed: ${error.message}`));
    reply.status(500).send({ success: false, error: error.message });
  }
});

// Helper function to update CSV with worker SID
function updateWorkOrderWithAgent(workOrderId, workerSid) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    let records = parse(csv, { columns: true });

    // Find and update the work order
    const record = records.find(r => r.work_order_id === workOrderId);
    if (record) {
      record.last_agent_sid = workerSid;
      console.log(chalk.green(`   ✅ Updated ${workOrderId} with agent ${workerSid}`));

      // Write back to CSV
      const newCsv = stringify(records, { header: true });
      fs.writeFileSync(csvPath, newCsv);
    } else {
      console.log(chalk.yellow(`   ⚠️  Work order ${workOrderId} not found in CSV`));
    }
  } catch (error) {
    console.error(chalk.red(`   ❌ Error updating CSV: ${error.message}`));
  }
}

// Update work order status in CSV
function updateWorkOrderStatus(workOrderId, newStatus) {
  try {
    const csvPath = 'work_orders.csv';
    const csv = fs.readFileSync(csvPath, 'utf8');
    let records = parse(csv, { columns: true });

    // Find and update the work order
    const record = records.find(r => r.work_order_id === workOrderId);
    if (record) {
      const oldStatus = record.status;
      record.status = newStatus;
      console.log(chalk.green(`   ✅ Updated ${workOrderId} status: ${oldStatus} → ${newStatus}`));

      // Write back to CSV
      const newCsv = stringify(records, { header: true });
      fs.writeFileSync(csvPath, newCsv);

      return true;
    } else {
      console.log(chalk.yellow(`   ⚠️  Work order ${workOrderId} not found in CSV`));
      return false;
    }
  } catch (error) {
    console.error(chalk.red(`   ❌ Error updating CSV status: ${error.message}`));
    return false;
  }
}

// Configure TaskRouter Event Callback URL
async function configureTaskRouterWebhook() {
  try {
    const twilio = require('twilio');
    const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

    const callbackUrl = `${process.env.NGROK_URL}/taskrouter-event`;

    await client.taskrouter.v1
      .workspaces(process.env.FLEX_WORKSPACE_SID)
      .update({
        eventCallbackUrl: callbackUrl,
        eventsFilter: 'task.created,reservation.accepted,task.completed' // Include task.completed for SMS trigger
      });

    console.log(chalk.green(`\n✅ TaskRouter webhook configured: ${callbackUrl}`));
    console.log(chalk.cyan(`   Events: task.created, reservation.accepted, task.completed`));
  } catch (error) {
    console.error(chalk.red(`\n❌ Failed to configure TaskRouter webhook: ${error.message}`));
  }
}

// Configure Intelligence Service webhook
async function configureIntelligenceWebhook() {
  const intelligenceServiceSid = process.env.INTELLIGENCE_SERVICE_SID;

  if (!intelligenceServiceSid) {
    console.log(chalk.yellow('⚠️  INTELLIGENCE_SERVICE_SID not configured - skipping Intelligence webhook setup'));
    return;
  }

  const webhookUrl = `${process.env.NGROK_URL}/intelligence-event`;

  try {
    const twilio = require('twilio');
    const client = twilio(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_AUTH_TOKEN
    );

    // Update Intelligence service webhook configuration
    await client.intelligence.v2
      .services(intelligenceServiceSid)
      .update({
        webhookUrl: webhookUrl,
        webhookHttpMethod: 'POST'
      });

    console.log(chalk.green(`✅ Intelligence webhook configured: ${webhookUrl}`));
    console.log(chalk.cyan(`   Events: transcriptionCompleted`));
  } catch (error) {
    console.error(chalk.red(`❌ Failed to configure Intelligence webhook: ${error.message}`));
  }
}

// ============================================================================
// WEBSOCKET MESSAGE HANDLERS
// ============================================================================

// Handle SETUP message - Initialize session when call starts
async function handleSetup(connection, data) {
  const sessionId = data.sessionId;
  const callerPhone = data.from;

  // NEW: Lookup ALL orders for this phone number (including completed)
  const allOrders = lookupExistingOrders(callerPhone);

  // Check for non-completed orders (active issues)
  let activeOrders = allOrders.filter(o => o.status !== 'Completed');

  // Extract customer name and gender from any order (even if completed)
  const customerName = allOrders.length > 0 ? allOrders[0].customer_name : null;
  const customerGender = allOrders.length > 0 && allOrders[0].gender ? allOrders[0].gender : 'male'; // Default to male if not known

  // AUTO-DISPATCH: If any active order is "Submitted", dispatch it before conversation starts
  let dispatchedThisSession = false; // Track if we dispatched during this session (for SMS)
  if (activeOrders.length > 0 && activeOrders[0].status === 'Submitted') {
    console.log(chalk.cyan(`   🚀 Auto-dispatching submitted order ${activeOrders[0].work_order_id} before conversation starts...`));
    const dispatched = await autoDispatchSubmittedOrder(
      activeOrders[0].work_order_id,
      callerPhone,
      customerName
    );
    if (dispatched) {
      // Update the status in our activeOrders array for system prompt
      activeOrders[0].status = 'Dispatched';
      dispatchedThisSession = true; // Mark that we dispatched during this session
      console.log(chalk.green(`   ✅ Order status updated to Dispatched for this session`));
    }
  }

  if (customerName) {
    console.log(chalk.cyan(`   📋 Returning customer: ${customerName} (${customerGender})`));
  } else {
    console.log(chalk.gray(`   👤 New customer (no name found in CSV) - gender defaults to: ${customerGender}`));
  }

  if (activeOrders.length > 0) {
    console.log(chalk.yellow(`   🔄 ${activeOrders.length} active order(s) found:`));
    activeOrders.forEach(o => {
      console.log(chalk.gray(`      - ${o.work_order_id}: ${o.trade} (${o.status})`));
    });
  } else if (allOrders.length > 0) {
    console.log(chalk.gray(`   ℹ️  Customer has ${allOrders.length} completed order(s) only`));
  }

  // Build and log the system prompt (will now have updated "Dispatched" status)
  const systemPrompt = buildSystemPrompt(customerName, activeOrders, allOrders);
  const promptPreview = systemPrompt.substring(0, 150).replace(/\n/g, ' ');
  console.log(chalk.magenta(`   📝 System Prompt (preview): ${promptPreview}...`));

  // Initialize session state
  sessions.set(sessionId, {
    sessionId,
    callSid: data.callSid,
    callerPhone,
    startTime: Date.now(),
    customerName: customerName, // Store for greeting
    customerGender: customerGender, // Store gender for task creation
    existingOrders: activeOrders, // Only non-completed for workflow
    dispatchedDuringSession: dispatchedThisSession, // Track if we auto-dispatched this session (for SMS)
    conversationHistory: [
      { role: "system", content: systemPrompt } // Use pre-built prompt
    ],
    interactions: [],
    metrics: {
      totalInteractions: 0,
      sttLatencies: [],
      llmLatencies: [],
      firstTokenLatencies: [],  // NEW: Track time to first token
      ttsLatencies: [],
      inputTokens: [],  // NEW: Track input token usage
      outputTokens: [],  // NEW: Track output token usage
      totalCallDuration: 0
    },
    collectedData: {
      customer_name: customerName, // Pre-populate from CSV if available
      property_address: null,
      intent: null,
      trade: null,
      is_emergency: false,
      summary: "",
      work_order_id: null,
      status: null,
      issue_summary: null,
      last_agent_sid: null
    },
    handoffData: null  // Store handoff payload for post-call display
  });

  logger.setup(`New call from ${callerPhone}`);
  console.log(chalk.blue(`   Session ID: ${sessionId}`));
  console.log(chalk.blue(`   Call SID: ${data.callSid}\n`));

  // Broadcast to dashboard
  broadcastToDashboard('session-start', {
    sessionId,
    callerPhone,
    callSid: data.callSid,
    timestamp: Date.now()
  });

  // Note: Initial greeting will be broadcast by the setTimeout below that triggers the AI
  // No need to broadcast here as "system" - the AI will generate and send it

  // If customer name is known, immediately broadcast to dashboard
  if (customerName) {
    // If there's an active order, broadcast full existing order details immediately
    if (activeOrders.length > 0) {
      const order = activeOrders[0]; // This already has updated "Dispatched" status from earlier auto-dispatch

      // PRE-POPULATE session.collectedData with existing order info
      const session = sessions.get(sessionId);
      session.collectedData.intent = 'existing';
      session.collectedData.work_order_id = order.work_order_id;
      session.collectedData.status = order.status; // Use status from activeOrders (already auto-dispatched if needed)
      session.collectedData.issue_summary = order.issue_summary;
      session.collectedData.summary = order.issue_summary;
      session.collectedData.trade = order.trade;
      session.collectedData.property_address = order.property_address;
      session.collectedData.last_agent_sid = order.last_agent_sid || '';

      console.log(chalk.green(`   ✅ Pre-populated session data with existing order: ${order.work_order_id} (Status: ${order.status})`));

      broadcastToDashboard('collected-data', {
        customer_name: customerName,
        phone_number: callerPhone,
        intent: 'existing',
        trade: order.trade,
        work_order_id: order.work_order_id,
        status: order.status, // Send status from activeOrders (already updated if auto-dispatched)
        is_emergency: false,
        summary: order.issue_summary,
        timestamp: Date.now()
      });
    } else {
      // Just returning customer with no active orders - send name only
      broadcastToDashboard('collected-data', {
        customer_name: customerName,
        timestamp: Date.now()
      });
    }
  }

  // Send setup response to enable debug events
  const setupResponse = {
    type: 'setup',
    debugEvents: true // Enable debug events to get agentSpeaking notifications
  };

  console.log(chalk.cyan('\n📤 Sending setup response with debug events enabled'));
  connection.send(JSON.stringify(setupResponse));

  // IMPORTANT: Send initial greeting immediately after setup
  // ConversationRelay waits for user input by default, but we want AI to greet first
  // Send a synthetic prompt to trigger the greeting from system prompt
  console.log(chalk.cyan('\n📤 Triggering initial AI greeting...'));

  // Small delay to ensure setup is complete
  setTimeout(async () => {
    try {
      // Get session from map
      const currentSession = sessions.get(sessionId);
      if (!currentSession) {
        console.error(chalk.red(`❌ Session ${sessionId} not found for initial greeting`));
        return;
      }

      // Get the first response from AI using the system prompt
      const response = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: optimizeConversationHistory(currentSession), // Use optimized history
        temperature: 0.7,
        max_tokens: 150
      });

      const initialGreeting = response.choices[0].message.content;

      // Add to conversation history
      currentSession.conversationHistory.push({
        role: 'assistant',
        content: initialGreeting
      });

      // Send to TTS
      connection.send(JSON.stringify({
        type: "text",
        token: initialGreeting,
        last: true,
        interruptible: true
      }));

      // Broadcast to dashboard
      broadcastToDashboard('transcript', {
        type: 'llm',
        text: initialGreeting,
        relayType: 'initial-greeting',
        timestamp: Date.now()
      });
      broadcastToDashboard('transcript', {
        type: 'tts',
        text: initialGreeting,
        relayType: 'initial-greeting',
        timestamp: Date.now()
      });

      console.log(chalk.green(`✅ Initial greeting sent: "${initialGreeting}"`));
    } catch (error) {
      console.error(chalk.red(`❌ Failed to send initial greeting: ${error.message}`));
    }
  }, 500); // 500ms delay to ensure setup completes
}

// Handle PROMPT message - User spoke, process with OpenAI
async function handlePrompt(connection, data) {
  const sessionId = data.sessionId;
  const session = sessions.get(sessionId);

  if (!session) {
    logger.error(`Session ${sessionId} not found`);
    return;
  }

  const userSpeech = data.voicePrompt;
  const interactionStart = Date.now();

  // Log STT output
  console.log('\n' + '='.repeat(80));
  console.log(chalk.bgGreen.black(' STT OUTPUT (Speech-to-Text) '));
  console.log('='.repeat(80));
  logger.user(`"${userSpeech}"`);
  console.log(chalk.green(`   Time: ${new Date().toISOString()}\n`));

  // Broadcast user speech to dashboard
  broadcastToDashboard('transcript', {
    type: 'user',
    text: userSpeech,
    relayType: 'prompt',
    timestamp: Date.now()
  });

  // Add user message to conversation history
  session.conversationHistory.push({
    role: "user",
    content: userSpeech
  });

  // Track interaction
  const interaction = {
    timestamp: Date.now(),
    userSpeech,
    sttLatency: 0, // Twilio handles STT
    llmStart: Date.now()
  };

  // Call OpenAI with streaming
  console.log('='.repeat(80));
  console.log(chalk.bgCyan.black(' CALLING LLM (OpenAI) WITH STREAMING '));
  console.log('='.repeat(80));

  const llmStart = Date.now();
  let openaiResponse;
  let llmLatency;

  try {
    const stream = await callOpenAIStream(session);
    let accumulatedContent = '';
    let accumulatedToolCalls = [];
    let isToolCall = false;
    let firstTokenReceived = false;

    let tokensTracked = false;

    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta;

      if (!delta) continue; // Skip if no delta

      // Track first token latency
      if (!firstTokenReceived && (delta.content || delta.tool_calls)) {
        firstTokenReceived = true;
        const firstTokenLatency = Date.now() - llmStart;
        session.metrics.firstTokenLatencies.push(firstTokenLatency);
        console.log(chalk.yellow(`⚡ First token: ${firstTokenLatency}ms`));
      }

      // Handle tool calls - must accumulate completely
      if (delta.tool_calls) {
        isToolCall = true;
        for (const toolCallDelta of delta.tool_calls) {
          const index = toolCallDelta.index;
          if (!accumulatedToolCalls[index]) {
            accumulatedToolCalls[index] = {
              id: toolCallDelta.id || '',
              type: 'function',
              function: { name: '', arguments: '' }
            };
          }
          if (toolCallDelta.id) {
            accumulatedToolCalls[index].id = toolCallDelta.id;
          }
          if (toolCallDelta.function?.name) {
            accumulatedToolCalls[index].function.name += toolCallDelta.function.name;
          }
          if (toolCallDelta.function?.arguments) {
            accumulatedToolCalls[index].function.arguments += toolCallDelta.function.arguments;
          }
        }
        continue;
      }

      // Stream text content immediately to Twilio
      if (delta.content && !isToolCall) {
        accumulatedContent += delta.content;

        if (connection.readyState === 1) {
          connection.send(JSON.stringify({
            type: "text",
            token: delta.content,
            last: false,
            interruptible: true
          }));
        }
      }

      // Handle completion
      if (chunk.choices[0]?.finish_reason) {
        llmLatency = Date.now() - llmStart;

        // Send final message for text responses
        if (connection.readyState === 1 && !isToolCall && accumulatedContent) {
          connection.send(JSON.stringify({
            type: "text",
            token: "",
            last: true,
            interruptible: true
          }));
        }

        if (chunk.usage) {
          tokensTracked = true;
          session.metrics.inputTokens.push(chunk.usage.prompt_tokens);
          session.metrics.outputTokens.push(chunk.usage.completion_tokens);
        }
      }
    }

    // Estimate tokens if usage not provided by API
    if (!tokensTracked && accumulatedContent) {
      estimateAndTrackTokens(session, accumulatedContent);
    }

    // Build response object
    if (isToolCall) {
      openaiResponse = {
        role: 'assistant',
        content: null,
        tool_calls: accumulatedToolCalls
      };
    } else {
      openaiResponse = {
        role: 'assistant',
        content: accumulatedContent
      };
    }

  } catch (error) {
    console.error(chalk.red('Streaming failed, falling back to buffered:'), error);

    // Fallback to non-streaming
    openaiResponse = await callOpenAI(session);
    llmLatency = Date.now() - llmStart;
  }

  interaction.llmLatency = llmLatency;
  session.metrics.llmLatencies.push(llmLatency);

  console.log(chalk.bgCyan.black(' LLM RESPONSE '));
  logger.llm(`Latency: ${llmLatency}ms`);

  // Handle OpenAI response
  if (openaiResponse && openaiResponse.tool_calls && openaiResponse.tool_calls.length > 0) {
    // Function calling - lookup work order
    console.log(chalk.cyan(`   Function Call: ${openaiResponse.tool_calls[0].function.name}`));

    const toolCallResult = await executeToolCall(session, openaiResponse.tool_calls[0]);

    console.log(chalk.cyan(`   Tool Result:`), chalk.gray(JSON.stringify(toolCallResult, null, 2)));

    // Add tool call and result to conversation history
    session.conversationHistory.push({
      role: "assistant",
      content: null,
      tool_calls: openaiResponse.tool_calls
    });
    session.conversationHistory.push({
      role: "tool",
      tool_call_id: openaiResponse.tool_calls[0].id,
      content: JSON.stringify(toolCallResult)
    });

    // Get next response from OpenAI after tool call with streaming
    console.log('='.repeat(80));
    console.log(chalk.bgMagenta.black(' GETTING FOLLOW-UP RESPONSE WITH STREAMING '));
    console.log('='.repeat(80));

    const followupStart = Date.now();
    let aiMessage = '';

    try {
      const followupStream = await callOpenAIStream(session);
      let firstFollowupToken = false;
      let followupTokensTracked = false;

      for await (const chunk of followupStream) {
        const delta = chunk.choices[0]?.delta;

        // Track first token
        if (!firstFollowupToken && delta.content) {
          firstFollowupToken = true;
          console.log(chalk.yellow(`⚡ Follow-up first token: ${Date.now() - followupStart}ms`));
        }

        // Stream content
        if (delta.content) {
          aiMessage += delta.content;

          if (connection.readyState === 1) {
            connection.send(JSON.stringify({
              type: "text",
              token: delta.content,
              last: false,
              interruptible: true
            }));
          }
        }

        // Handle completion
        if (chunk.choices[0]?.finish_reason) {
          if (connection.readyState === 1) {
            connection.send(JSON.stringify({
              type: "text",
              token: "",
              last: true,
              interruptible: true
            }));
          }

          // Track token usage
          if (chunk.usage) {
            followupTokensTracked = true;
            session.metrics.inputTokens.push(chunk.usage.prompt_tokens);
            session.metrics.outputTokens.push(chunk.usage.completion_tokens);
          }
        }
      }

      if (!followupTokensTracked && aiMessage) {
        estimateAndTrackTokens(session, aiMessage);
      }
    } catch (error) {
      console.error(chalk.red('Follow-up streaming failed, falling back:'), error);
      const nextResponse = await callOpenAI(session);
      aiMessage = nextResponse.content;

      // Send buffered response
      if (connection.readyState === 1) {
        connection.send(JSON.stringify({
          type: "text",
          token: aiMessage,
          last: true,
          interruptible: true
        }));
      }
    }

    session.conversationHistory.push({
      role: "assistant",
      content: aiMessage
    });

    interaction.aiResponse = aiMessage;
    const ttsLatency = Date.now() - followupStart;
    interaction.ttsLatency = ttsLatency;
    session.metrics.ttsLatencies.push(ttsLatency);

    console.log(chalk.cyan(`   Text: "${aiMessage}"`));
    console.log(chalk.magenta(`   Total follow-up latency: ${ttsLatency}ms`));

    logger.tts(`Sent to Twilio: "${aiMessage}"`);
    console.log(chalk.magenta(`   TTS Send Latency: ${ttsLatency}ms`));
    console.log('='.repeat(80) + '\n');

    // Extract data from conversation
    extractDataFromConversation(session);

    // Broadcast to dashboard
    broadcastToDashboard('transcript', {
      type: 'llm',
      text: aiMessage,
      relayType: 'prompt',
      timestamp: Date.now()
    });
    broadcastToDashboard('transcript', {
      type: 'tts',
      text: aiMessage,
      relayType: 'prompt',
      timestamp: Date.now()
    });

  } else {
    // Regular text response (no function call) - already streamed above
    const aiMessage = openaiResponse.content;

    session.conversationHistory.push({
      role: "assistant",
      content: aiMessage
    });

    interaction.aiResponse = aiMessage;
    interaction.ttsLatency = 0; // Already sent during streaming

    // Log completion
    console.log('='.repeat(80));
    console.log(chalk.bgMagenta.black(' STREAMED TO TTS (ElevenLabs via Twilio) '));
    console.log('='.repeat(80));
    console.log(chalk.cyan(`   Complete text: "${aiMessage}"`));
    logger.tts(`Streamed to Twilio: "${aiMessage}"`);
    console.log('='.repeat(80) + '\n');

    // Extract data from conversation
    extractDataFromConversation(session);

    // Broadcast to dashboard
    broadcastToDashboard('transcript', {
      type: 'llm',
      text: aiMessage,
      relayType: 'prompt',
      timestamp: Date.now()
    });
    broadcastToDashboard('transcript', {
      type: 'tts',
      text: aiMessage,
      relayType: 'prompt',
      timestamp: Date.now()
    });
  }

  // Broadcast collected data to dashboard
  const broadcastData = {
    customer_name: session.collectedData.customer_name,
    property_address: session.collectedData.property_address,
    intent: session.collectedData.intent,
    trade: session.collectedData.trade,
    is_emergency: session.collectedData.is_emergency,
    work_order_id: session.collectedData.work_order_id,
    status: session.collectedData.status,
    issue_summary: session.collectedData.issue_summary,
    summary: session.collectedData.summary,
    timestamp: Date.now()
  };

  // For "both" scenario, include existing order data separately
  if (session.collectedData.intent === 'both' && session.existingOrderData) {
    broadcastData.existing_status = session.existingOrderData.status;
    broadcastData.existing_trade = session.existingOrderData.trade;
    broadcastData.existing_summary = session.existingOrderData.summary;
  }

  broadcastToDashboard('collected-data', broadcastData);

  // Store interaction metrics
  interaction.totalLatency = Date.now() - interactionStart;
  session.interactions.push(interaction);
  session.metrics.totalInteractions++;

  logger.latency(`Total: ${interaction.totalLatency}ms`);
  console.log(chalk.yellow(`   LLM: ${interaction.llmLatency}ms`));
  console.log(chalk.yellow(`   TTS Send: ${interaction.ttsLatency}ms\n`));
  logger.divider();
  console.log();

  // Check if handoff to Flex is needed
  if (await shouldHandoff(session)) {
    logger.handoff('Triggering handoff to Flex agent...');

    // Generate call summary for agent
    const callSummary = generateCallSummary(session);

    // Build handoff payload (filter out null/undefined values)
    // For "both" scenario, treat as NEW order with combined callSummary
    const work_order_status = session.collectedData.intent === 'both' ? 'new' : session.collectedData.intent;

    const rawPayload = {
      client_name: "Invitation Homes",
      caller_number: session.callerPhone,
      customer_name: session.collectedData.customer_name,
      gender: session.customerGender, // Include gender (defaults to 'male' if not known)
      property_address: session.collectedData.property_address,
      work_order_status: work_order_status, // "new", "existing", or "both" converted to "new"
      callSummary: callSummary, // This will mention both issues for "both" scenario
      sentiment: "neutral",
      trade: session.collectedData.trade, // NEW issue trade
      is_emergency: session.collectedData.is_emergency, // NEW issue emergency
      last_agent_sid: session.collectedData.last_agent_sid
    };

    if (session.collectedData.intent === 'existing') {
      rawPayload.work_order_id = session.collectedData.work_order_id;
      rawPayload.status = session.collectedData.status;
      rawPayload.issue_summary = session.collectedData.issue_summary;
    }

    // Remove null/undefined/empty values
    const handoffPayload = {};
    Object.keys(rawPayload).forEach(key => {
      const value = rawPayload[key];
      if (value !== null && value !== undefined && value !== '') {
        handoffPayload[key] = value;
      }
    });

    console.log(chalk.cyan('\n📤 Prepared handoff data:'));
    console.log(chalk.gray(JSON.stringify(handoffPayload, null, 2)));

    // Store handoff data and wait for debug event to signal TTS completion
    session.handoffData = handoffPayload;
    session.waitingForHandoff = true;
    session.handoffConnection = connection;

    const lastMessage = session.conversationHistory[session.conversationHistory.length - 1]?.content || '';
    session.finalTransferMessage = lastMessage;

    console.log(chalk.yellow('\n⏱️  Handoff ready - waiting for TTS completion signal from debug events...'));
    console.log(chalk.yellow(`   Final message: "${lastMessage.substring(0, 80)}..."`));
    console.log(chalk.yellow(`   Looking for: agentSpeaking="off" OR tokens-played debug event\n`));
  }
}

// Generate human-readable call summary for Flex agent
function generateCallSummary(session) {
  const data = session.collectedData;

  if (data.intent === "new") {
    const emergency = data.is_emergency ? " (EMERGENCY)" : "";
    return `New ${data.trade || 'maintenance'} issue${emergency}: ${data.summary || 'Details needed'}`;
  } else if (data.intent === "existing") {
    return `Existing work order ${data.work_order_id} (${data.status}): ${data.summary || 'Status inquiry'}`;
  } else if (data.intent === "both" && session.existingOrderData) {
    // For "both" scenario, mention BOTH the existing order AND the new issue
    const emergency = data.is_emergency ? " (EMERGENCY)" : "";
    const existingPart = `Existing WO ${session.existingOrderData.work_order_id} (${session.existingOrderData.trade} - ${session.existingOrderData.status})`;
    const newPart = `New ${data.trade || 'maintenance'} issue${emergency}: ${data.summary || 'Details needed'}`;
    return `${existingPart} + ${newPart}`;
  }

  return "Customer requesting assistance";
}

// Handle INTERRUPT message - User interrupted AI speech
async function handleInterrupt(connection, data) {
  const sessionId = data.sessionId;
  const session = sessions.get(sessionId);

  if (!session) {
    logger.error(`Session ${sessionId} not found for interrupt`);
    return;
  }

  const interruptedSpeech = data.utteranceUntilInterrupt;

  logger.interrupt(`User interrupted after ${data.durationUntilInterruptMs}ms`);
  console.log(chalk.red(`   User said: "${interruptedSpeech}"`));

  // Broadcast to dashboard
  broadcastToDashboard('transcript', {
    type: 'interrupt',
    text: `[INTERRUPT] User said: "${interruptedSpeech}" (${data.durationUntilInterruptMs}ms)`,
    relayType: 'interrupt',
    timestamp: Date.now()
  });

  // If user actually said something during interrupt, process it
  if (interruptedSpeech && interruptedSpeech.trim().length > 0) {
    console.log(chalk.yellow('   Processing interrupted speech as new prompt...\n'));

    // Add to conversation history
    session.conversationHistory.push({
      role: "user",
      content: interruptedSpeech
    });

    // Broadcast user speech
    broadcastToDashboard('transcript', {
      type: 'user',
      text: interruptedSpeech,
      relayType: 'interrupt-prompt',
      timestamp: Date.now()
    });

    // Process with OpenAI
    const llmStart = Date.now();

    try {
      const stream = await callOpenAIStream(session);
      let accumulatedContent = '';
      let firstTokenReceived = false;
      let interruptTokensTracked = false;

      for await (const chunk of stream) {
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        // Track first token
        if (!firstTokenReceived && delta.content) {
          firstTokenReceived = true;
          const firstTokenLatency = Date.now() - llmStart;
          session.metrics.firstTokenLatencies.push(firstTokenLatency);
          console.log(chalk.yellow(`⚡ First token (after interrupt): ${firstTokenLatency}ms`));
        }

        // Stream content
        if (delta.content) {
          accumulatedContent += delta.content;

          if (connection.readyState === 1) {
            connection.send(JSON.stringify({
              type: "text",
              token: delta.content,
              last: false,
              interruptible: true
            }));
          }
        }

        // Handle completion
        if (chunk.choices[0]?.finish_reason) {
          if (connection.readyState === 1) {
            connection.send(JSON.stringify({
              type: "text",
              token: "",
              last: true,
              interruptible: true
            }));
          }

          // Track tokens
          if (chunk.usage) {
            interruptTokensTracked = true;
            session.metrics.inputTokens.push(chunk.usage.prompt_tokens);
            session.metrics.outputTokens.push(chunk.usage.completion_tokens);
          }
        }
      }

      if (!interruptTokensTracked && accumulatedContent) {
        estimateAndTrackTokens(session, accumulatedContent);
      }

      const llmLatency = Date.now() - llmStart;
      session.metrics.llmLatencies.push(llmLatency);

      // Add AI response to history
      session.conversationHistory.push({
        role: "assistant",
        content: accumulatedContent
      });

      console.log(chalk.green(`   AI Response: "${accumulatedContent}"`));
      console.log(chalk.green(`   Latency: ${llmLatency}ms\n`));

      // Broadcast to dashboard
      broadcastToDashboard('transcript', {
        type: 'llm',
        text: accumulatedContent,
        relayType: 'interrupt-response',
        timestamp: Date.now()
      });

      // Extract data from conversation
      extractDataFromConversation(session);

    } catch (error) {
      console.error(chalk.red('Error processing interrupted speech:'), error);
    }
  } else {
    console.log(chalk.gray('   No speech detected, waiting for next prompt...\n'));
  }
}

// Handle ERROR message
async function handleError(connection, data) {
  logger.error(data.description);

  // Broadcast to dashboard
  broadcastToDashboard('transcript', {
    type: 'error',
    text: `[ERROR] ${data.description}`,
    relayType: 'error',
    timestamp: Date.now()
  });
}

// Handle INFO message - ConversationRelay sends info events like agentSpeaking status
async function handleInfo(connection, data) {
  const sessionId = data.sessionId;
  const session = sessions.get(sessionId);

  if (!session) return;

  // Log info events (disabled for cleaner console output)
  // console.log(chalk.blue(`ℹ️  [INFO] ${data.name}: ${data.value}`));

  // Broadcast to dashboard
  broadcastToDashboard('transcript', {
    type: 'info',
    text: `[INFO] ${data.name}: ${data.value}`,
    relayType: 'info',
    timestamp: Date.now()
  });

  // Check if agent finished speaking (agentSpeaking: "off") and we're waiting for handoff
  if (data.name === 'agentSpeaking' && data.value === 'off' && session.waitingForHandoff) {
    console.log(chalk.green('\n✅ Agent finished speaking (agentSpeaking: off) - sending handoff now'));
    console.log(chalk.cyan(`   Connection readyState: ${connection.readyState}`));

    try {
      const endMessage = {
        type: "end",
        handoffData: JSON.stringify(session.handoffData)
      };

      console.log(chalk.cyan('   Sending end message:'));
      console.log(chalk.gray(JSON.stringify(endMessage, null, 2)));

      connection.send(JSON.stringify(endMessage));

      console.log(chalk.green('📤 Handoff "end" message sent to ConversationRelay\n'));
      session.waitingForHandoff = false;
    } catch (error) {
      console.log(chalk.red(`\n❌ ERROR sending end message: ${error.message}`));
      console.log(chalk.red(`   Stack: ${error.stack}\n`));
    }
  }
}

// Handle DEBUG message - Debug events from ConversationRelay (if enabled)
async function handleDebug(connection, data) {
  const sessionId = data.sessionId;
  const session = sessions.get(sessionId);

  if (!session) return;

  console.log(chalk.blue('\n' + '='.repeat(80)));
  console.log(chalk.blue.bold('[DEBUG EVENT RECEIVED]'));
  console.log(chalk.blue('Full debug data:'));
  console.log(chalk.gray(JSON.stringify(data, null, 2)));
  console.log(chalk.blue('='.repeat(80)));
}

// ============================================================================
// OPENAI INTEGRATION
// ============================================================================

// Call OpenAI with conversation history
async function callOpenAI(session) {
  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: optimizeConversationHistory(session),
    tools: useCase.tools,
    tool_choice: "auto"
  });

  return response.choices[0].message;
}

async function callOpenAIStream(session) {
  const stream = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: optimizeConversationHistory(session),
    tools: useCase.tools,
    tool_choice: "auto",
    stream: true,
    stream_options: { include_usage: true }
  });

  return stream;
}

// Execute tool/function call
async function executeToolCall(session, toolCall) {
  const functionName = toolCall.function.name;
  const args = JSON.parse(toolCall.function.arguments);

  const handler = useCase.toolHandlers[functionName];
  if (handler) {
    const result = await handler(args);

    // Store customer info if that function was called
    if (functionName === 'store_customer_info') {
      session.collectedData.customer_name = args.customer_name;
      session.collectedData.property_address = args.property_address;
    }

    if (functionName === 'lookup_work_order' && result.found) {
      session.collectedData.intent = "existing";
      session.collectedData.work_order_id = result.work_order_id;
      session.collectedData.customer_name = result.customer_name;
      session.collectedData.property_address = result.property_address;
      session.collectedData.status = result.status;
      session.collectedData.issue_summary = result.issue_summary;
      session.collectedData.summary = result.issue_summary;
      session.collectedData.trade = result.trade;
      session.collectedData.last_agent_sid = result.last_agent_sid || '';
    }

    return result;
  }

  return { error: "Function not found" };
}

// Optimize conversation history to reduce token usage
function optimizeConversationHistory(session) {
  const history = session.conversationHistory;
  const systemPrompt = history[0];
  const recentMessages = history.slice(-20);
  return [systemPrompt, ...recentMessages];
}

function estimateAndTrackTokens(session, content) {
  const estimatedOutputTokens = Math.ceil(content.split(/\s+/).length * 1.3);
  const estimatedInputTokens = Math.ceil(optimizeConversationHistory(session).map(m => m.content || '').join(' ').split(/\s+/).length * 1.3);
  session.metrics.inputTokens.push(estimatedInputTokens);
  session.metrics.outputTokens.push(estimatedOutputTokens);
}

// Extract intent, trade, emergency, and summary from conversation
function extractDataFromConversation(session) {
  const history = session.conversationHistory;
  const userMessages = history.filter(m => m.role === 'user').map(m => m.content?.toLowerCase() || '');
  const allText = userMessages.join(' ');

  // Detect intent (new issue vs existing order vs BOTH)
  const existingKeywords = ['called earlier', 'called before', 'where is', 'status', 'checking on', 'following up', 'check on'];
  const newKeywords = [
    // General issue indicators
    'broken', 'not working', 'issue', 'problem', 'need help', 'fix', 'repair',
    'new issue', 'different issue', 'another issue',
    // Plumbing
    'leak', 'leaking', 'dripping', 'pipe', 'drain', 'clogged', 'toilet', 'faucet', 'water',
    // Electrical
    'light', 'lights', 'outlet', 'power', 'electric', 'sparking', 'flickering',
    // HVAC
    'heat', 'heating', 'air', 'ac', 'cooling', 'temperature', 'thermostat',
    // General/Pest/Other
    'bug', 'bugs', 'pest', 'pests', 'rodent', 'mouse', 'rat', 'cockroach', 'infestation',
    'noise', 'smell', 'smoke', 'crack', 'damage', 'damaged'
  ];
  const bothIndicators = ['also', 'and', 'plus', 'additionally', 'but also', 'and i have', 'also have'];

  const hasExistingKeywords = existingKeywords.some(k => allText.includes(k));
  const hasNewKeywords = newKeywords.some(k => allText.includes(k));
  const hasBothIndicators = bothIndicators.some(k => allText.includes(k));

  if (!session.collectedData.intent) {
    // Check for BOTH scenario first
    if (hasExistingKeywords && hasNewKeywords && hasBothIndicators) {
      console.log(chalk.yellow(`   🔄 Intent: BOTH - customer wants to check existing order AND report new issue`));
      session.collectedData.intent = 'both';
    } else if (hasExistingKeywords) {
      session.collectedData.intent = 'existing';
    } else if (hasNewKeywords) {
      session.collectedData.intent = 'new';
    }
  } else if (session.collectedData.intent === 'existing') {
    // Check if customer now mentions a DIFFERENT trade than their existing order
    // This indicates they have a NEW issue in addition to the existing one
    const existingTrade = session.collectedData.trade;
    const plumbingKeywords = ['water', 'leak', 'pipe', 'drain', 'toilet', 'faucet', 'heater', 'plumb'];
    const electricalKeywords = ['light', 'bulb', 'outlet', 'power', 'electric', 'wiring', 'breaker', 'spark'];
    const hvacKeywords = ['heat', 'air', 'ac', 'hvac', 'temperature', 'thermostat', 'furnace', 'cooling'];

    let mentionsDifferentTrade = false;
    if (existingTrade === 'Plumbing') {
      mentionsDifferentTrade = electricalKeywords.some(k => allText.includes(k)) || hvacKeywords.some(k => allText.includes(k));
    } else if (existingTrade === 'Electrical') {
      mentionsDifferentTrade = plumbingKeywords.some(k => allText.includes(k)) || hvacKeywords.some(k => allText.includes(k));
    } else if (existingTrade === 'HVAC') {
      mentionsDifferentTrade = plumbingKeywords.some(k => allText.includes(k)) || electricalKeywords.some(k => allText.includes(k));
    }

    // Debug logging
    console.log(chalk.gray(`   Existing trade: ${existingTrade}`));
    console.log(chalk.gray(`   All text: "${allText.substring(0, 200)}..."`));
    console.log(chalk.gray(`   Electrical keywords found: ${electricalKeywords.filter(k => allText.includes(k)).join(', ') || 'none'}`));
    console.log(chalk.gray(`   Plumbing keywords found: ${plumbingKeywords.filter(k => allText.includes(k)).join(', ') || 'none'}`));
    console.log(chalk.gray(`   HVAC keywords found: ${hvacKeywords.filter(k => allText.includes(k)).join(', ') || 'none'}`));

    if (mentionsDifferentTrade) {
      console.log(chalk.yellow(`   🔄 Intent changed to BOTH - customer mentions different trade than existing order`));
      console.log(chalk.yellow(`      Existing: ${existingTrade}, New keywords detected in conversation`));
      session.collectedData.intent = 'both';

      // Keep existing work order fields separate
      // Store existing order data before it gets overwritten by new issue data
      session.existingOrderData = {
        work_order_id: session.collectedData.work_order_id,
        status: session.collectedData.status,
        trade: session.collectedData.trade,
        summary: session.collectedData.summary,
        is_emergency: session.collectedData.is_emergency
      };

      // Clear new issue fields so they can be re-collected
      session.collectedData.trade = null;
      session.collectedData.is_emergency = false;
      session.collectedData.summary = "";

      // Broadcast intent change to dashboard with existing order data
      broadcastToDashboard('collected-data', {
        customer_name: session.customerName,
        property_address: session.collectedData.property_address,
        intent: 'both',
        work_order_id: session.existingOrderData.work_order_id,
        existing_status: session.existingOrderData.status,
        existing_trade: session.existingOrderData.trade,
        existing_summary: session.existingOrderData.summary,
        // New issue fields start empty
        trade: null,
        is_emergency: false,
        summary: "",
        timestamp: Date.now()
      });
    }
  }

  // Detect trade category (for new issues or both scenarios)
  // Allow refinement: General can be upgraded to specific category as more info is gathered
  if (session.collectedData.intent === 'new' || session.collectedData.intent === 'both') {
    const plumbingKeywords = ['water', 'leak', 'pipe', 'drain', 'toilet', 'faucet', 'heater', 'plumb'];
    const electricalKeywords = ['light', 'outlet', 'power', 'electric', 'wiring', 'breaker', 'spark'];
    const hvacKeywords = ['heat', 'air', 'ac', 'hvac', 'temperature', 'thermostat', 'furnace', 'cooling'];

    // Detect specific trade (or refine from General)
    if (plumbingKeywords.some(k => allText.includes(k))) {
      session.collectedData.trade = 'Plumbing';
    } else if (electricalKeywords.some(k => allText.includes(k))) {
      session.collectedData.trade = 'Electrical';
    } else if (hvacKeywords.some(k => allText.includes(k))) {
      session.collectedData.trade = 'HVAC';
    } else if (!session.collectedData.trade) {
      // Only set to General if not already set
      session.collectedData.trade = 'General';
    }
    // Note: If already set to a specific category, don't downgrade to General
  }

  // Detect emergency status (always check, can upgrade from false to true)
  if (session.collectedData.intent === 'new' || session.collectedData.intent === 'both') {
    const emergencyKeywords = [
      // Fire/electrical hazards
      'fire', 'smoke', 'spark', 'sparks', 'sparking', 'burning', 'burnings', 'burns', 'burnt', 'flames',
      // Water hazards
      'flooding', 'flood', 'flooded',
      // Gas hazards
      'gas leak', 'gas smell', 'gas odor',
      // Temperature emergencies
      'no heat', 'freezing', 'frozen pipes',
      // User explicitly says emergency
      'emergency', 'emergencies', 'urgent', 'immediate', 'right now', 'asap', 'critical', 'major', 'dangerous', 'hazard'
    ];
    const nonEmergencyKeywords = ['not emergency', 'slow', 'small', 'drip', 'minor', 'not urgent', 'no flood'];

    // Check for emergency keywords first (priority)
    if (emergencyKeywords.some(k => allText.includes(k))) {
      session.collectedData.is_emergency = true;
    } else if (nonEmergencyKeywords.some(k => allText.includes(k))) {
      session.collectedData.is_emergency = false;
    }

    // Also check if AI asked "is this an emergency?" and user responded "yes"
    // Look at last 2 conversation turns
    if (session.conversationHistory.length >= 2) {
      const lastAI = session.conversationHistory[session.conversationHistory.length - 2];
      const lastUser = session.conversationHistory[session.conversationHistory.length - 1];

      if (lastAI?.role === 'assistant' && lastUser?.role === 'user') {
        const aiAskedAboutEmergency = lastAI.content?.toLowerCase().includes('is this an emergency') ||
                                      lastAI.content?.toLowerCase().includes('this an emergency') ||
                                      lastAI.content?.toLowerCase().includes('emergency situation');

        const userSaidYes = lastUser.content?.toLowerCase().trim() === 'yes' ||
                           lastUser.content?.toLowerCase().trim() === 'yeah' ||
                           lastUser.content?.toLowerCase().includes('yes it is') ||
                           lastUser.content?.toLowerCase().includes('yes, it is');

        if (aiAskedAboutEmergency && userSaidYes) {
          session.collectedData.is_emergency = true;
          console.log(chalk.green('   ✅ Emergency confirmed by user response to AI question'));
        }
      }
    }

    // Debug: Log emergency detection result
    console.log(chalk.cyan(`   🚨 Emergency Detection: ${session.collectedData.is_emergency ? 'YES' : 'NO'}`));
    if (session.collectedData.is_emergency) {
      const matchedKeywords = emergencyKeywords.filter(k => allText.includes(k));
      console.log(chalk.cyan(`      Matched keywords: ${matchedKeywords.join(', ')}`));
    }
  }

  // Build summary from user messages
  // If we detected intent as "new" or "both", capture what user said about the issue
  if (session.collectedData.intent === 'new' || session.collectedData.intent === 'both') {
    console.log(chalk.blue('\n🔍 Extracting summary from user messages:'));

    let relevantMessages = [];

    if (session.collectedData.intent === 'both') {
      // For "both" scenario: Capture messages AFTER intent changed to "both"
      // These messages describe the NEW issue (not the existing one)
      const allMessages = session.conversationHistory.filter(m => m.role === 'user');

      console.log(chalk.gray(`   Total user messages: ${allMessages.length}`));
      console.log(chalk.gray(`   Last 5 user messages: ${allMessages.slice(-5).map(m => '"' + m.content + '"').join(', ')}`));

      // Take last few user messages that describe the new issue
      // Skip simple responses like "yes", "no", but KEEP messages with issue descriptions
      relevantMessages = allMessages
        .slice(-5) // Look at last 5 user messages
        .map(m => m.content || '')
        .filter(msg => {
          const msgLower = msg.toLowerCase().trim();
          // Skip very short responses or simple yes/no
          // But keep anything with issue-related content
          const isShortResponse = ['yes', 'no', 'ok', 'yeah', 'yep', 'nope'].includes(msgLower);
          const hasContent = msgLower.length > 10 ||
                            msgLower.includes('also') ||
                            msgLower.includes('light') ||
                            msgLower.includes('leak') ||
                            msgLower.includes('heat') ||
                            msgLower.includes('power');

          return !isShortResponse && hasContent;
        });

      console.log(chalk.blue(`   📋 Found ${relevantMessages.length} messages about new issue after filtering`));
    } else {
      // For "new" intent: Take all substantive user messages
      relevantMessages = userMessages.filter(msg => {
        const msgLower = msg.toLowerCase().trim();
        // Skip very short or non-descriptive responses
        return msgLower.length > 5 &&
               !['yes', 'no', 'ok', 'yeah', 'yep', 'nope'].includes(msgLower);
      });

      console.log(chalk.blue(`   📋 Found ${relevantMessages.length} user messages`));
    }

    // Log each message
    relevantMessages.forEach(msg => {
      console.log(chalk.gray(`   "${msg.substring(0, 80)}..."`));
    });

    // Combine messages into summary
    if (relevantMessages.length > 0) {
      // If multiple messages, join them with semicolons
      let summary = relevantMessages.join('; ');

      // Clean up
      summary = summary.trim();
      // Capitalize first letter
      summary = summary.charAt(0).toUpperCase() + summary.slice(1);
      // Remove trailing punctuation before adding period
      summary = summary.replace(/[;,\s]+$/, '');
      // Remove common filler phrases
      summary = summary.replace(/^(uh|um|well|so|like),?\s*/gi, '');

      // Limit length to keep it reasonable
      if (summary.length > 200) {
        summary = summary.substring(0, 197) + '...';
      }

      session.collectedData.summary = summary;
      console.log(chalk.green(`   ✅ Summary: "${summary}"`));
    } else {
      console.log(chalk.yellow(`   ⚠️  No substantive messages found, using generic summary`));
      session.collectedData.summary = "Customer reported a maintenance issue";
    }
  }
}

// ============================================================================
// HANDOFF LOGIC
// ============================================================================

// Use LLM to detect if AI is ready to handoff (not just mentioning it)
async function detectHandoffIntent(aiMessage) {
  if (!aiMessage) return false;

  // First check for explicit handoff phrases (most reliable)
  const msg = aiMessage.toLowerCase();
  const explicitHandoffPhrases = [
    'please stay on the line',
    'please hold',
    'connecting you now',
    'transferring you now',
    "i'm connecting you",
    "i'm transferring you",
    'one moment while i connect',
    'just a moment while i transfer'
  ];

  const hasExplicitHandoff = explicitHandoffPhrases.some(phrase => msg.includes(phrase));

  if (hasExplicitHandoff) {
    console.log(chalk.cyan(`   ✅ Direct handoff phrase detected: "${aiMessage.substring(0, 100)}..."`));
    return true;
  }

  // Fallback to LLM detection for edge cases
  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{
        role: 'system',
        content: `You are analyzing an AI assistant's message to determine if it's READY TO TRANSFER the call RIGHT NOW.

Return "YES" if the AI is:
- Actively saying "connecting you" or "let me connect you" as the FINAL action
- Using transfer language like "I'm connecting" or "transferring you"
- Says "let me connect you" WITHOUT then asking for more information
- Has explicitly finished asking ALL questions (no questions in the message)

Return "NO" if:
- The message contains ANY question mark (?) - means still collecting info
- Says "let me" followed by COLLECTING more details or information
- Mentions transfer but then asks for more details in the same message

Respond with ONLY "YES" or "NO".`
      }, {
        role: 'user',
        content: aiMessage
      }],
      temperature: 0,
      max_tokens: 5
    });

    const result = response.choices[0].message.content.trim().toUpperCase();
    console.log(chalk.cyan(`   🤖 LLM handoff detection: ${result}`));
    return result === 'YES';
  } catch (error) {
    console.error(chalk.red(`   ❌ LLM handoff detection failed: ${error.message}`));
    return false;
  }
}

async function shouldHandoff(session) {
  const data = session.collectedData;

  // Use LLM to intelligently detect if AI is ready to handoff
  const lastAIMsg = session.conversationHistory
    .filter(m => m.role === 'assistant')
    .slice(-1)[0];

  const aiReadyToTransfer = await detectHandoffIntent(lastAIMsg?.content || '');

  // Debug logging to see what's missing
  console.log(chalk.yellow('\n🔍 Checking shouldHandoff():'));
  console.log(chalk.yellow(`   intent: ${data.intent}`));
  console.log(chalk.yellow(`   aiReadyToTransfer: ${aiReadyToTransfer ? '✅' : '❌'}`));
  console.log(chalk.yellow(`   Last AI message: "${lastAIMsg?.content?.substring(0, 80)}..."`));

  // NEW ORDER: Only handoff if AI explicitly signaled readiness AND has required data
  if (data.intent === "new") {
    console.log(chalk.cyan('\n📝 NEW ORDER - Checking requirements:'));
    console.log(chalk.yellow(`   customer_name: ${data.customer_name ? '✅' : '❌'}`));
    console.log(chalk.yellow(`   property_address: ${data.property_address ? '✅' : '❌'}`));
    console.log(chalk.yellow(`   trade: ${data.trade ? '✅' : '❌'}`));
    console.log(chalk.yellow(`   summary: ${data.summary ? '✅ "' + data.summary + '"' : '❌ EMPTY'}`));

    if (data.customer_name && data.property_address && data.trade && data.summary && aiReadyToTransfer) {
      console.log(chalk.green('✅ ALL CONDITIONS MET - TRIGGERING HANDOFF\n'));
      return true;
    }
    console.log(chalk.red('❌ NEW ORDER - Missing required data\n'));
    return false;
  }

  // EXISTING ORDER: Status-based handoff
  if (data.intent === "existing") {
    console.log(chalk.cyan('\n📋 EXISTING ORDER - Checking requirements:'));
    console.log(chalk.yellow(`   work_order_id: ${data.work_order_id ? '✅ ' + data.work_order_id : '❌'}`));
    console.log(chalk.yellow(`   status: ${data.status ? '✅ ' + data.status : '❌'}`));

    if (!data.work_order_id) {
      console.log(chalk.red('❌ EXISTING ORDER - Missing work_order_id\n'));
      return false;
    }

    if (!aiReadyToTransfer) {
      console.log(chalk.red('❌ EXISTING ORDER - AI has not signaled ready to transfer\n'));
      return false;
    }

    // Submitted = needs scheduling → HANDOFF
    if (data.status === "Submitted") {
      console.log(chalk.green('✅ Status is Submitted - TRIGGERING HANDOFF\n'));
      return true;
    }

    // Dispatched = handoff if customer wants to speak to agent
    if (data.status === "Dispatched") {
      console.log(chalk.green('✅ Status is Dispatched and customer wants agent - TRIGGERING HANDOFF\n'));
      return true;
    }

    // Completed = handoff only if follow-up concern detected
    if (data.status === "Completed") {
      const lastMsg = session.conversationHistory[session.conversationHistory.length - 1];
      const hasConcerns = lastMsg.content?.toLowerCase().includes('concern') ||
                          lastMsg.content?.toLowerCase().includes('problem') ||
                          lastMsg.content?.toLowerCase().includes('still');
      if (hasConcerns) {
        console.log(chalk.green('✅ Status is Completed but concerns detected - TRIGGERING HANDOFF\n'));
        return true;
      }
      console.log(chalk.yellow('⚠️  Status is Completed and no concerns - NO HANDOFF\n'));
      return false;
    }

    console.log(chalk.yellow(`⚠️  Status is ${data.status} - NO HANDOFF\n`));
    return false;
  }

  // BOTH SCENARIO: Existing order + new issue
  if (data.intent === "both") {
    console.log(chalk.cyan('\n🔄 BOTH SCENARIO - Checking requirements:'));
    console.log(chalk.yellow(`   work_order_id: ${data.work_order_id ? '✅ ' + data.work_order_id : '❌'}`));
    console.log(chalk.yellow(`   existing_status: ${data.status ? '✅ ' + data.status : '❌'}`));
    console.log(chalk.yellow(`   NEW trade: ${data.trade ? '✅ ' + data.trade : '❌ EMPTY'}`));
    console.log(chalk.yellow(`   NEW emergency: ${data.is_emergency !== undefined ? '✅ ' + data.is_emergency : '❌ EMPTY'}`));
    console.log(chalk.yellow(`   NEW summary: ${data.summary ? '✅ "' + data.summary + '"' : '❌ EMPTY'}`));
    console.log(chalk.yellow(`   aiReadyToTransfer: ${aiReadyToTransfer ? '✅' : '❌'}`));

    // Must have existing work order AND AI explicitly says to transfer
    // Trade is sufficient for new issue - summary can be captured by agent
    if (data.work_order_id && data.trade && aiReadyToTransfer) {
      console.log(chalk.green('✅ BOTH - Existing order + new trade identified + AI ready - TRIGGERING HANDOFF\n'));
      console.log(chalk.gray(`   Note: Agent will capture full new issue details during call`));
      return true;
    }

    console.log(chalk.red('❌ BOTH - Still collecting new issue details or AI not ready\n'));
    return false;
  }

  console.log(chalk.red('❌ NO HANDOFF - Intent not recognized\n'));
  return false;
}

// ============================================================================
// SESSION FINALIZATION & METRICS
// ============================================================================

async function finalizeSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;

  const totalDuration = Date.now() - session.startTime;
  session.metrics.totalCallDuration = totalDuration;

  // Calculate averages
  const avgLLM = session.metrics.llmLatencies.length > 0
    ? Math.round(session.metrics.llmLatencies.reduce((a, b) => a + b, 0) / session.metrics.llmLatencies.length)
    : 0;

  const avgFirstToken = session.metrics.firstTokenLatencies.length > 0
    ? Math.round(session.metrics.firstTokenLatencies.reduce((a, b) => a + b, 0) / session.metrics.firstTokenLatencies.length)
    : 0;

  const avgTTS = session.metrics.ttsLatencies.length > 0
    ? Math.round(session.metrics.ttsLatencies.reduce((a, b) => a + b, 0) / session.metrics.ttsLatencies.length)
    : 0;

  // Calculate tokens per second (TPS)
  const totalOutputTokens = session.metrics.outputTokens.length > 0
    ? session.metrics.outputTokens.reduce((a, b) => a + b, 0)
    : 0;
  const totalLLMTime = session.metrics.llmLatencies.length > 0
    ? session.metrics.llmLatencies.reduce((a, b) => a + b, 0)
    : 0;
  const avgTPS = totalLLMTime > 0
    ? Math.round((totalOutputTokens / totalLLMTime) * 1000) // Convert ms to seconds
    : 0;

  // Detect intent from conversation if not set
  if (!session.collectedData.intent) {
    const lastMessages = session.conversationHistory.slice(-3).map(m => m.content).join(' ').toLowerCase();
    if (lastMessages.includes('leak') || lastMessages.includes('broken') || lastMessages.includes('repair')) {
      session.collectedData.intent = "new";

      // Extract details from conversation
      session.conversationHistory.forEach(msg => {
        if (msg.role === 'user') {
          const content = msg.content.toLowerCase();
          if (content.includes('plumb') || content.includes('leak') || content.includes('water')) {
            session.collectedData.trade = 'Plumbing';
          } else if (content.includes('electric') || content.includes('spark') || content.includes('wire')) {
            session.collectedData.trade = 'Electrical';
          } else if (content.includes('heat') || content.includes('ac') || content.includes('hvac')) {
            session.collectedData.trade = 'HVAC';
          }

          if (content.includes('flood') || content.includes('fire') || content.includes('spark')) {
            session.collectedData.is_emergency = true;
          }

          session.collectedData.summary = msg.content;
        }
      });
    }
  }

  // Output final call data
  console.log('\n\n');
  logger.divider();
  logger.summary(`Session ${sessionId}`);
  logger.divider();
  console.log();

  console.log(chalk.cyan.bold('📞 Call Information:'));
  console.log(chalk.cyan(`   Call SID: ${session.callSid}`));
  console.log(chalk.cyan(`   Caller: ${session.callerPhone}`));
  console.log(chalk.cyan(`   Duration: ${Math.round(totalDuration / 1000)}s (${totalDuration}ms)`));
  console.log(chalk.cyan(`   Total Interactions: ${session.metrics.totalInteractions}\n`));

  console.log(chalk.green.bold('📋 Collected Data:'));
  const finalData = {
    intent: session.collectedData.intent,
    phone_number: session.callerPhone,
    call_sid: session.callSid,
    timestamp: new Date().toISOString()
  };

  if (session.collectedData.intent === "existing") {
    finalData.work_order_id = session.collectedData.work_order_id;
    finalData.status = session.collectedData.status;
  } else {
    finalData.trade = session.collectedData.trade;
    finalData.is_emergency = session.collectedData.is_emergency;
    finalData.summary = session.collectedData.summary;
  }

  console.log(chalk.green(JSON.stringify(finalData, null, 2)));

  // NOTE: SMS is now sent immediately during auto-dispatch in handleSetup()
  // No need to send it here in finalizeSession anymore

  console.log(chalk.yellow.bold('\n⏱️  Latency Analysis:'));
  console.log(chalk.yellow(`   Total Call Duration: ${Math.round(totalDuration / 1000)}s`));
  console.log(chalk.yellow(`   Number of Interactions: ${session.metrics.totalInteractions}`));

  if (session.metrics.llmLatencies.length > 0) {
    console.log(chalk.yellow.bold('\n   LLM Latencies:'));
    console.log(chalk.yellow(`     Average: ${avgLLM}ms`));
    console.log(chalk.yellow(`     Min: ${Math.min(...session.metrics.llmLatencies)}ms`));
    console.log(chalk.yellow(`     Max: ${Math.max(...session.metrics.llmLatencies)}ms`));
    console.log(chalk.yellow(`     All: [${session.metrics.llmLatencies.join(', ')}]ms`));
  }

  if (session.metrics.firstTokenLatencies.length > 0) {
    console.log(chalk.yellow.bold('\n   ⚡ First Token Latencies (Streaming):'));
    console.log(chalk.yellow(`     Average: ${avgFirstToken}ms`));
    console.log(chalk.yellow(`     Min: ${Math.min(...session.metrics.firstTokenLatencies)}ms`));
    console.log(chalk.yellow(`     Max: ${Math.max(...session.metrics.firstTokenLatencies)}ms`));
    console.log(chalk.yellow(`     All: [${session.metrics.firstTokenLatencies.join(', ')}]ms`));
  }

  if (totalOutputTokens > 0 && avgTPS > 0) {
    console.log(chalk.yellow.bold('\n   🚀 Token Performance:'));
    console.log(chalk.yellow(`     Total Input Tokens: ${session.metrics.inputTokens.reduce((a, b) => a + b, 0)}`));
    console.log(chalk.yellow(`     Total Output Tokens: ${totalOutputTokens}`));
    console.log(chalk.yellow(`     Average TPS: ${avgTPS} tokens/sec`));
  }

  if (session.metrics.ttsLatencies.length > 0) {
    console.log(chalk.yellow.bold('\n   TTS Send Latencies:'));
    console.log(chalk.yellow(`     Average: ${avgTTS}ms`));
    console.log(chalk.yellow(`     Min: ${Math.min(...session.metrics.ttsLatencies)}ms`));
    console.log(chalk.yellow(`     Max: ${Math.max(...session.metrics.ttsLatencies)}ms`));
    console.log(chalk.yellow(`     All: [${session.metrics.ttsLatencies.join(', ')}]ms`));
  }

  console.log(chalk.magenta.bold('\n💬 Conversation Transcript:'));
  session.conversationHistory.forEach((msg, idx) => {
    if (msg.role === 'user') {
      console.log(chalk.green(`   [${idx}] USER: ${msg.content}`));
    } else if (msg.role === 'assistant' && msg.content) {
      console.log(chalk.cyan(`   [${idx}] AIDEN: ${msg.content}`));
    }
  });

  console.log('\n');
  logger.divider();
  logger.handoff('Call ended, transferred to human agent');
  logger.divider();
  console.log('\n\n');

  // Calculate average call latency (total time / interactions)
  const avgCallLatency = session.metrics.totalInteractions > 0
    ? Math.round(totalDuration / session.metrics.totalInteractions)
    : 0;

  // Broadcast latency summary to dashboard (includes handoff data if available)
  broadcastToDashboard('latency-summary', {
    sessionId,
    callSid: session.callSid,
    totalInteractions: session.metrics.totalInteractions,
    avgLLM,
    avgFirstToken,  // NEW: First token latency
    avgTPS,  // NEW: Tokens per second
    avgTTS,
    avgCallLatency,
    totalDuration,
    totalInputTokens: session.metrics.inputTokens.reduce((a, b) => a + b, 0),
    totalOutputTokens,
    interactions: session.interactions.map(i => ({
      llm: i.llmLatency,
      tts: i.ttsLatency
    })),
    handoffData: session.handoffData,  // Include handoff data for post-call display
    timestamp: Date.now()
  });

  // Clean up
  sessions.delete(sessionId);
}

// ============================================================================
// WEBSOCKET SERVER SETUP
// ============================================================================

fastify.register(websocketPlugin);

fastify.register(async function (fastify) {
  // Dashboard WebSocket endpoint
  fastify.get('/dashboard-ws', { websocket: true }, (connection) => {
    dashboardClients.add(connection);
    console.log(chalk.cyan(`[DASHBOARD] Client connected. Total clients: ${dashboardClients.size}`));

    connection.on('close', () => {
      dashboardClients.delete(connection);
      console.log(chalk.cyan(`[DASHBOARD] Client disconnected. Total clients: ${dashboardClients.size}`));
    });
  });

  // ConversationRelay WebSocket endpoint
  fastify.get('/ws', { websocket: true }, (connection, req) => {
    let currentSessionId = null;

    connection.on('message', async (messageBuffer) => {
      try {
        const data = JSON.parse(messageBuffer.toString());

        // Count message types for debugging
        const msgType = data.type || 'unknown';
        messageTypeCounter[msgType] = (messageTypeCounter[msgType] || 0) + 1;

        // Log ALL incoming messages to see what ConversationRelay is sending
        console.log(chalk.gray('\n' + '─'.repeat(80)));
        console.log(chalk.bgGray.white(` 📨 WebSocket Message #${Object.values(messageTypeCounter).reduce((a,b) => a+b, 0)} - Type: ${msgType.toUpperCase()} `));
        console.log(chalk.gray('─'.repeat(80)));
        console.log(chalk.gray(JSON.stringify(data, null, 2)));
        console.log(chalk.gray('─'.repeat(80)));

        // Store session ID for cleanup and inject it into subsequent messages
        if (data.type === 'setup') {
          currentSessionId = data.sessionId;
        } else {
          // ConversationRelay doesn't send sessionId in every message, so we inject it
          data.sessionId = currentSessionId;
        }

        // Route message to appropriate handler
        switch (data.type) {
          case 'setup':
            await handleSetup(connection, data);
            break;
          case 'prompt':
            await handlePrompt(connection, data);
            break;
          case 'interrupt':
            await handleInterrupt(connection, data);
            break;
          case 'error':
            await handleError(connection, data);
            break;
          case 'debug':
            await handleDebug(connection, data);
            break;
          case 'info':
            await handleInfo(connection, data);
            break;
          default:
            console.log(chalk.yellow(`⚠️  UNHANDLED MESSAGE TYPE: ${data.type}`));
            console.log(chalk.yellow(`   This might be a debug event or new message type!`));
        }
      } catch (error) {
        logger.error(`WebSocket message error: ${error.message}`);
      }
    });

    connection.on('close', async () => {
      console.log(chalk.bgBlue.white('\n📊 WebSocket Connection Closed - Message Type Summary:'));
      console.log(chalk.blue('─'.repeat(80)));
      Object.entries(messageTypeCounter).forEach(([type, count]) => {
        console.log(chalk.blue(`   ${type}: ${count} message(s)`));
      });
      console.log(chalk.blue('─'.repeat(80)));

      if (!messageTypeCounter['debug']) {
        console.log(chalk.yellow('⚠️  NO DEBUG EVENTS RECEIVED!'));
        console.log(chalk.yellow('   Debug attribute may not be working or format is different.'));
      }

      if (currentSessionId) {
        await finalizeSession(currentSessionId);
      }
    });

    connection.on('error', (error) => {
      logger.error(`WebSocket connection error: ${error.message}`);
    });
  });
});

// ============================================================================
// SERVER STARTUP WITH NGROK
// ============================================================================

async function startServer() {
  try {
    // Validate Flex configuration
    const flexVars = ['FLEX_WORKSPACE_SID', 'FLEX_WORKFLOW_SID'];
    const missingFlex = flexVars.filter(v => !process.env[v]);

    if (missingFlex.length > 0) {
      console.error(chalk.red(`❌ Missing Flex configuration: ${missingFlex.join(', ')}`));
      console.error(chalk.yellow('   Add these to your .env file'));
      process.exit(1);
    }

    // Start Fastify server
    await fastify.listen({ port: process.env.PORT || 3000, host: '0.0.0.0' });

    console.log(chalk.green.bold('\n✅ Server started on port ' + (process.env.PORT || 3000)));

    console.log(chalk.green('\n✅ Flex Configuration:'));
    console.log(chalk.cyan(`   Workspace SID: ${process.env.FLEX_WORKSPACE_SID}`));
    console.log(chalk.cyan(`   Workflow SID: ${process.env.FLEX_WORKFLOW_SID}`));

    // Optional: Warn if Twilio credentials missing (not required for TwiML approach)
    if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) {
      console.log(chalk.yellow('\n⚠️  Twilio Account credentials not configured'));
      console.log(chalk.yellow('   These are optional for TwiML-based handoff'));
      console.log(chalk.yellow('   Add TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN if needed\n'));
    }

    // Use external ngrok URL if provided, otherwise start ngrok
    if (process.env.NGROK_URL) {
      const url = process.env.NGROK_URL;
      console.log(chalk.cyan.bold('\n🌐 Using external ngrok tunnel:'));
      console.log(chalk.cyan('   Public URL: ' + url));
      console.log(chalk.cyan('   Webhook URL: ' + url + '/incoming-call'));
      console.log(chalk.cyan('   Dashboard URL: ' + url + '/dashboard'));
      console.log(chalk.yellow('\n📝 Configure your Twilio phone number:'));
      console.log(chalk.yellow('   Voice URL: ' + url + '/incoming-call'));
      console.log(chalk.yellow('   Method: POST\n'));
    } else {
      // Start ngrok tunnel
      const url = await ngrok.connect({
        addr: process.env.PORT || 3000,
        authtoken: process.env.NGROK_AUTH_TOKEN // Optional
      });

      console.log(chalk.cyan.bold('\n🌐 Ngrok tunnel established:'));
      console.log(chalk.cyan('   Public URL: ' + url));
      console.log(chalk.cyan('   Webhook URL: ' + url + '/incoming-call'));
      console.log(chalk.cyan('   Dashboard URL: ' + url + '/dashboard'));
      console.log(chalk.yellow('\n📝 Configure your Twilio phone number:'));
      console.log(chalk.yellow('   Voice URL: ' + url + '/incoming-call'));
      console.log(chalk.yellow('   Method: POST\n'));
    }

    console.log(chalk.yellow('\n🔧 Debug URLs:'));
    console.log(chalk.cyan(`   Tasks: https://console.twilio.com/us1/develop/taskrouter/workspaces/${process.env.FLEX_WORKSPACE_SID}/tasks`));
    console.log(chalk.cyan(`   Workers: https://console.twilio.com/us1/develop/taskrouter/workspaces/${process.env.FLEX_WORKSPACE_SID}/workers`));
    console.log(chalk.cyan(`   Workflow: https://console.twilio.com/us1/develop/taskrouter/workspaces/${process.env.FLEX_WORKSPACE_SID}/workflows/${process.env.FLEX_WORKFLOW_SID}`));

    // Configure TaskRouter webhook to capture worker assignments
    if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
      await configureTaskRouterWebhook();
      await configureIntelligenceWebhook();
    }

    logger.divider();
    console.log(chalk.green.bold('\n🎙️  Ready to receive calls!\n'));
    logger.divider();

  } catch (error) {
    logger.error(`Server startup failed: ${error.message}`);
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n\nShutting down gracefully...');
  await ngrok.kill();
  await fastify.close();
  process.exit(0);
});

// Start the server
startServer();
