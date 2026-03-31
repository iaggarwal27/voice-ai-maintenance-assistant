# Claude Code Development Guide

This file provides context for AI assistants (like Claude Code) working on this voice AI maintenance assistant project.

## 🎯 Project Overview

Real-time voice AI assistant for property maintenance intake with intelligent routing and seamless handoff to human agents via Twilio Flex. The system demonstrates modern voice AI capabilities with streaming responses, context optimization, and multi-scenario handling.

## 🏗️ Architecture

### Core Components

1. **server.js** (~3200 lines) - Main application server
   - Fastify web server with WebSocket support
   - Twilio ConversationRelay integration (voice orchestration)
   - OpenAI GPT-4o streaming integration
   - Flex TaskRouter handoff logic
   - Real-time dashboard broadcasting via WebSocket
   - CSV-based work order management

2. **use-cases/maintenance-assistant.js** - AI assistant configuration
   - TwiML settings (voice provider, STT, TTS)
   - System prompt and conversation flow logic
   - OpenAI function tools definitions
   - Tool handler implementations

3. **public/dashboard.html** - Real-time monitoring UI
   - WebSocket client for live updates
   - Conversation transcript display
   - Latency metrics visualization
   - Performance graphs

4. **sms-handler.js** - SMS webhook processor
   - Imported by server.js for SMS flows
   - Handles inbound text messages

### Key Design Decisions

#### 1. Streaming Over Buffering
**Rationale:** Streaming reduces perceived latency by delivering first tokens quickly
**Implementation:** `callOpenAIStream()` with chunk-by-chunk delivery to Twilio
**Trade-off:** More complex error handling, must buffer tool calls completely before execution

#### 2. Conversation History Optimization
**Rationale:** Reduce token usage while maintaining conversation quality
**Implementation:** `optimizeConversationHistory()` keeps system prompt + last 20 messages (sliding window)
**Trade-off:** Very long conversations lose early context (acceptable for maintenance intake use case)

#### 3. GPT-4o Model Selection
**Rationale:** Faster response generation compared to GPT-4
**Implementation:** Model specified in all `openai.chat.completions.create()` calls
**Trade-off:** Slightly different behavior characteristics, but acceptable for conversational AI

#### 4. CSV Storage
**Rationale:** Simplicity for demos, easy inspection, version control friendly
**Implementation:** Synchronous read/write with csv-parse/csv-stringify
**Trade-off:** Not suitable for high-scale production, no concurrent write protection

## 📋 Code Conventions

### Session Management
```javascript
const sessions = new Map(); // sessionId → session object

const session = {
  sessionId: String,
  callSid: String,
  callerPhone: String,
  conversationHistory: Array, // OpenAI message format
  collectedData: Object,      // Customer info, intent, trade, etc.
  metrics: {
    llmLatencies: [],
    firstTokenLatencies: [],
    inputTokens: [],
    outputTokens: []
  }
};
```

### Logging Pattern
```javascript
// Use chalk for colored console output
console.log(chalk.green('✅ Success message'));
console.log(chalk.yellow('⚠️  Warning message'));
console.log(chalk.red('❌ Error message'));
console.log(chalk.cyan('ℹ️  Info message'));

// Use logger object for structured output
logger.user(`"${userSpeech}"`);
logger.llm(`Latency: ${latency}ms`);
```

### Error Handling Pattern
```javascript
try {
  const stream = await callOpenAIStream(session);
  // ... streaming logic
} catch (error) {
  console.error(chalk.red('Streaming failed, falling back:'), error);
  // Fallback to non-streaming
  const response = await callOpenAI(session);
}
```

## 🔑 Key Functions Reference

### Core Flow Functions

**`handleSetup(connection, data)`**
- Called when ConversationRelay WebSocket connects
- Initializes session object with call metadata
- Sends welcome greeting to caller
- Returns: void

**`handlePrompt(connection, data)`**
- Processes user speech from STT (data.voicePrompt)
- Calls OpenAI with streaming enabled
- Handles function/tool calls (lookup_work_order, store_customer_info)
- Streams response tokens to Twilio in real-time
- Determines if handoff is needed
- Returns: void

**`handleInterrupt(connection, data)`**
- Processes interrupted speech (user interrupted AI mid-sentence)
- Re-invokes OpenAI with accumulated speech
- Maintains conversation flow
- Returns: void

**`shouldHandoff(session)`**
- Determines if conversation is ready for agent handoff
- Checks: has customer name, property address, issue details
- Returns: boolean

**`finalizeSession(sessionId)`**
- Called when call ends
- Writes work order to CSV
- Calculates average metrics
- Broadcasts final statistics to dashboard
- Returns: void

### Optimization Functions

**`optimizeConversationHistory(session)`**
- Implements sliding window to reduce token usage
- Always keeps system prompt (first message)
- Keeps last 20 messages only
- Returns: Array of messages for OpenAI

**`estimateAndTrackTokens(session, content)`**
- Fallback when OpenAI doesn't provide token usage data
- Uses word count × 1.3 heuristic
- Tracks in session.metrics
- Returns: void

**`callOpenAIStream(session)`**
- Makes streaming API call with optimized history
- Enables `stream: true` and `stream_options: { include_usage: true }`
- Returns: AsyncIterable stream

**`callOpenAI(session)`**
- Non-streaming fallback for error cases
- Uses same model and optimization
- Returns: message object

## ⚠️ Critical Implementation Details

### 1. ConversationRelay TwiML Configuration
```xml
<ConversationRelay
  url="wss://your-server.com/ws"
  interruptible="true"
  preemptible="true"
  reportInputDuringAgentSpeech="speech"
  transcriptionProvider="Deepgram"
  ttsProvider="ElevenLabs"
/>
```

**Why each attribute matters:**
- `interruptible="true"` - Allows user to interrupt AI mid-sentence
- `preemptible="true"` - Stops AI speech immediately when interrupted
- `reportInputDuringAgentSpeech="speech"` - Captures user speech even while AI is talking (enables interrupts)

**Important Trade-off:** Setting `reportInputDuringAgentSpeech="speech"` may cause echo (AI's voice transcribed as user input) but is necessary for interruption functionality. Setting to `"none"` eliminates echo but breaks interruption handling.

### 2. Streaming Token Accumulation
```javascript
let accumulatedContent = '';
let accumulatedToolCalls = [];
let isToolCall = false;

for await (const chunk of stream) {
  const delta = chunk.choices?.[0]?.delta;
  if (!delta) continue; // Skip empty chunks

  if (delta.tool_calls) {
    isToolCall = true;
    // Must accumulate tool calls completely before execution
    // Cannot execute with partial arguments
    for (const toolCallDelta of delta.tool_calls) {
      // Merge chunks by index
    }
  }

  if (delta.content) {
    accumulatedContent += delta.content;
    // Stream immediately to Twilio for low latency
    connection.send(JSON.stringify({
      type: "text",
      token: delta.content,
      last: false,
      interruptible: true
    }));
  }
}
```

**Critical:** Tool calls CANNOT be streamed to execution - must buffer completely until all arguments are received. Text responses SHOULD stream immediately.

### 3. Work Order CSV Structure
```csv
work_order_id,phone_number,customer_name,gender,property_address,issue_summary,trade,status,emergency,created_at,last_agent_sid
```

**Field constraints:**
- `work_order_id` - Format: WO-001, WO-002, etc. (auto-generated)
- `trade` - MUST be one of: Plumbing, Electrical, HVAC, General
- `status` - MUST be one of: Submitted, Dispatched, Completed
- `emergency` - Boolean string: "true" or "false"
- `last_agent_sid` - Twilio Worker SID for known agent routing (may be empty string)
- `gender` - For voice selection: "male" or "female" (defaults to "male")

### 4. "Both" Scenario Handling
Special case when user has existing order BUT also reports a new issue:

```javascript
if (session.collectedData.intent === 'both') {
  // 1. Existing order already looked up and acknowledged
  // 2. Collect NEW issue details: trade, emergency, summary
  // 3. DON'T re-ask name/address (already have them from existing order)
  // 4. Create NEW work order (not update existing one)
  // 5. Mention BOTH in callSummary for agent context
}
```

**Dynamic System Prompt Modification:**
When existing order found, system prompt is prepended with context:
```javascript
const dynamicPrompt = `RETURNING CUSTOMER - You already know:
Name: ${customerName}
Address: ${order.property_address}
Existing issue: ${order.trade} (${order.status})

If they mention a NEW issue...`;
```

## 🚫 What NOT to Do

### ❌ Don't Modify Without Understanding Impact

1. **System Prompt** (`use-cases/maintenance-assistant.js`)
   - Already optimized for token efficiency (~650 tokens)
   - Every word carefully chosen for behavior and cost
   - Only change for specific behavior bugs

2. **Conversation History Window (20 messages)**
   - Carefully tuned balance of context retention vs. API cost
   - Smaller window = missing context, degraded quality
   - Larger window = higher cost, slower responses

3. **Model Selection (GPT-4o)**
   - GPT-4 is slower (tested and rejected)
   - GPT-3.5 is too unreliable for complex multi-turn conversations
   - Don't change without thorough testing

4. **CSV File Path (`./work_orders.csv`)**
   - Hardcoded in multiple places
   - Referenced in server.js and maintenance-assistant.js
   - Change requires updating all references

### ❌ Common Pitfalls to Avoid

1. **Adding excessive console.log statements**
   - Output already optimized for clarity
   - Use chalk colors and keep concise

2. **Removing `estimateAndTrackTokens()` fallback**
   - OpenAI streaming doesn't always include token usage data
   - Fallback ensures metrics always populate

3. **Changing `reportInputDuringAgentSpeech` to "none"**
   - Completely breaks interruption handling
   - Echo is acceptable trade-off for natural conversations

4. **Buffering streaming responses before sending**
   - Defeats the entire purpose of streaming
   - Re-introduces high perceived latency

5. **Making CSV operations asynchronous**
   - Current synchronous design prevents race conditions
   - Async would require locking mechanism

## 🧪 Testing Approach

### Manual Testing Flow

1. Call Twilio number
2. Open dashboard at `http://localhost:3000`
3. Monitor real-time updates
4. Test these scenarios:

**Test Case 1: New Issue**
```
User: "I have a leak in my bathroom"
Expected: Collects name, address, trade, emergency, then hands off
```

**Test Case 2: Existing Order**
```
User: "I called earlier about my HVAC"
Expected: Looks up by phone, provides status, asks if anything else
```

**Test Case 3: Both Scenarios**
```
User: Inquires about existing order
AI: Provides status
User: "I also have a new plumbing issue"
Expected: Collects new issue WITHOUT re-asking name/address
```

**Test Case 4: Interruption**
```
AI: Speaking response...
User: Interrupts mid-sentence with "wait"
Expected: AI stops, processes "wait", responds appropriately
```

### Key Metrics to Monitor
- First token latency (should be <1 second)
- Total LLM latency (should be <2 seconds)
- Dashboard responsiveness (updates should be instant)
- Work order CSV population (check after call ends)
- Token tracking (verify non-zero values)

### Debugging Tools
```javascript
// Check session state
console.log(chalk.cyan(JSON.stringify(session.collectedData, null, 2)));

// Track streaming chunks
console.log(chalk.yellow(`⚡ Chunk received: "${delta.content}"`));

// Verify history optimization
console.log(chalk.gray(`History optimized: ${session.conversationHistory.length} → ${optimizeConversationHistory(session).length} messages`));

// Check tool execution
console.log(chalk.magenta(`Tool result: ${JSON.stringify(toolResult)}`));
```

## 🔄 Common Modification Scenarios

### Adding a New OpenAI Function/Tool

1. **Define in `use-cases/maintenance-assistant.js`:**
```javascript
tools: [
  {
    type: "function",
    function: {
      name: "new_function_name",
      description: "Clear description for OpenAI",
      parameters: {
        type: "object",
        properties: {
          param1: { type: "string", description: "..." }
        },
        required: ["param1"]
      }
    }
  }
]
```

2. **Add handler:**
```javascript
toolHandlers: {
  new_function_name: async ({ param1 }) => {
    // Implementation
    return { success: true, data: ... };
  }
}
```

3. **Server.js automatically routes** via `executeToolCall()` - no changes needed there

### Changing AI Conversation Behavior

1. Modify system prompt in `use-cases/maintenance-assistant.js`
2. Keep prompt under 700 tokens (use OpenAI tokenizer to verify)
3. Test with multiple conversation scenarios
4. Verify handoff logic still triggers correctly
5. Check "both" scenario still works

### Adding New Performance Metrics

1. **Initialize in session** (server.js ~line 1543):
```javascript
metrics: {
  newMetricName: []
}
```

2. **Track during operation:**
```javascript
session.metrics.newMetricName.push(value);
```

3. **Calculate average in `finalizeSession()`** (~line 2879)

4. **Add to dashboard broadcast** (~line 2964)

5. **Display in dashboard.html** (~line 1475)

### Modifying Work Order Fields

1. Update CSV header in `work_orders_template.csv`
2. Update write logic in `finalizeSession()`
3. Update read/parse logic in tool handlers
4. Update CSV_SCHEMA.md documentation
5. Test with new and existing orders

## 🎓 Key Implementation Learnings

### Successful Patterns

1. **Streaming drastically improves perceived latency** - First token delivery feels instant compared to buffering entire response

2. **Conversation history windowing works well** - Keeping 20 recent messages maintains quality while significantly reducing token costs

3. **Interruption handling requires specific TwiML configuration** - Must use `reportInputDuringAgentSpeech="speech"` despite echo risk

4. **Token estimation fallback is essential** - OpenAI streaming API doesn't consistently provide usage data in all chunks

5. **Tool calls must be fully buffered** - Cannot execute with partial arguments; must accumulate all chunks first

6. **CSV is sufficient for demos** - Simple, inspectable, version-control friendly; database would be overkill

7. **Dynamic system prompt prepending** - Effective pattern for providing context about returning customers without bloating base prompt

### Gotchas to Remember

- WebSocket `readyState === 1` check before sending prevents crashes
- Empty `delta` chunks must be skipped with `if (!delta) continue`
- Tool call accumulation uses `index` to merge chunks correctly
- Session cleanup in `finalizeSession()` must happen after all operations
- CSV write is synchronous to prevent race conditions
- Gender field defaults to "male" if not detected

## 🔗 Related Documentation

- [Twilio ConversationRelay Docs](https://www.twilio.com/docs/voice/conversationrelay)
- [OpenAI Streaming API](https://platform.openai.com/docs/api-reference/streaming)
- [Twilio Flex TaskRouter](https://www.twilio.com/docs/flex/developer/routing)
- [Twilio Conversational Intelligence](https://www.twilio.com/docs/flex/developer/insights/voice-intelligence)
- [CSV_SCHEMA.md](CSV_SCHEMA.md) - Work order field definitions

## 🤝 Development Workflow

When working on this codebase:

1. **Read this file first** to understand architecture and patterns
2. **Check existing implementation** before adding new features
3. **Test with real phone calls** - Unit tests can't catch conversation flow issues
4. **Monitor dashboard during testing** - Visual feedback is invaluable
5. **Measure performance impact** - Check metrics before/after changes
6. **Document significant changes** - Update this file and README.md

### Code Review Checklist

Before committing changes:
- [ ] Tested with real phone call (not just code review)
- [ ] Dashboard displays correctly with new changes
- [ ] No regression in latency metrics
- [ ] Console output is clean and informative
- [ ] Work orders write correctly to CSV
- [ ] No hardcoded credentials or API keys
- [ ] Error handling covers edge cases
- [ ] Code follows existing patterns

---

**File Purpose:** Provide context and guidelines for AI assistants working on this project
**Target Audience:** Claude Code, GitHub Copilot, or other AI development assistants
**Last Updated:** March 2026
