const twilio = require('twilio');
const fs = require('fs');
const { parse } = require('csv-parse/sync');
const { stringify } = require('csv-stringify/sync');
const chalk = require('chalk');

class SMSHandler {
  constructor(accountSid, authToken, fromNumber) {
    this.client = twilio(accountSid, authToken);
    this.fromNumber = fromNumber; // Twilio number to send SMS from
    this.conversationsServiceSid = null; // Will be fetched on first use
  }

  // Get or fetch the Flex Conversations Service SID
  async getConversationsServiceSid() {
    if (this.conversationsServiceSid) {
      return this.conversationsServiceSid;
    }

    try {
      // Fetch Flex configuration to get the CHAT service SID (not flexServiceInstanceSid!)
      const config = await this.client.flexApi.v1.configuration().fetch();
      this.conversationsServiceSid = config.chatServiceInstanceSid; // This is the correct field!
      console.log(chalk.cyan(`   📋 Flex Conversations Service SID: ${this.conversationsServiceSid}`));
      return this.conversationsServiceSid;
    } catch (error) {
      console.error(chalk.red(`   ❌ Failed to fetch Flex config: ${error.message}`));
      throw error;
    }
  }

  // Helper to access conversation using correct Flex service SID
  async getConversationClient(conversationSid) {
    const serviceSid = await this.getConversationsServiceSid();

    // Return conversation client using Flex service
    return this.client.conversations.v1
      .services(serviceSid)
      .conversations(conversationSid);
  }

  // Helper function to update work order status in CSV
  updateWorkOrderStatus(workOrderId, updates) {
    try {
      const csv = fs.readFileSync('work_orders.csv', 'utf8');
      const records = parse(csv, { columns: true });

      const orderIndex = records.findIndex(r => r.work_order_id === workOrderId);
      if (orderIndex !== -1) {
        records[orderIndex] = { ...records[orderIndex], ...updates };

        const updatedCsv = stringify(records, { header: true });
        fs.writeFileSync('work_orders.csv', updatedCsv);
        console.log(chalk.green(`   ✅ Updated work order ${workOrderId} in CSV`));
        return true;
      } else {
        console.log(chalk.yellow(`   ⚠️  Work order ${workOrderId} not found in CSV`));
        return false;
      }
    } catch (error) {
      console.error(chalk.red(`   ❌ Failed to update CSV: ${error.message}`));
      return false;
    }
  }

  // Send dispatch notification SMS via Flex Interactions API
  async sendDispatchNotificationViaInteractions(phoneNumber, customerName, technicianName, workOrderId, lastAgentSid) {
    const message = `This is Invitation Homes. This is to let you know ${technicianName} has been sent and will be right there shortly in 30 minutes for your work order ${workOrderId}.`;

    // Get agent's friendly name
    let agentName = 'Agent';
    try {
      const worker = await this.client.taskrouter.v1
        .workspaces(process.env.FLEX_WORKSPACE_SID)
        .workers(lastAgentSid)
        .fetch();
      agentName = worker.friendlyName;
      console.log(chalk.cyan(`   👤 Agent: ${agentName}`));
    } catch (err) {
      console.log(chalk.yellow(`   ⚠️  Could not fetch agent name: ${err.message}`));
    }

    try {
      // Step 1: Create Interaction (Flex auto-creates Conversation via Conversations Address)
      const interaction = await this.client.flexApi.v1.interaction.create({
        channel: {
          type: "sms",
          initiated_by: "agent",
          participants: [{
            address: phoneNumber,
            proxy_address: this.fromNumber,
            friendly_name: customerName
          }]
        },
        routing: {
          properties: {
            workspace_sid: process.env.FLEX_WORKSPACE_SID,
            workflow_sid: process.env.FLEX_WORKFLOW_SID,
            queue_sid: process.env.FLEX_QUEUE_SID,
            worker_sid: lastAgentSid,
            task_channel_unique_name: "sms",
            attributes: {
              customerName: customerName,
              customerAddress: phoneNumber,
              work_order_id: workOrderId,
              type: "sms",
              direction: "outbound",
              notification_type: "dispatch"
            }
          }
        }
      });

      console.log(chalk.green(`   ✅ Interaction created: ${interaction.sid}`));

      // Step 2: Extract Conversation SID from interaction response
      const attributes = JSON.parse(interaction.routing.properties.attributes);
      const conversationSid = attributes.conversationSid;

      console.log(chalk.cyan(`   💬 Conversation SID: ${conversationSid}`));

      // Step 3: Get conversation client (uses correct Flex service SID from .env)
      const conversation = await this.getConversationClient(conversationSid);

      // Step 4: Add customer as SMS participant with friendly name
      console.log(chalk.cyan(`   👤 Ensuring customer SMS participant...`));
      try {
        const participant = await conversation.participants.create({
          'messagingBinding.address': phoneNumber,           // Customer phone
          'messagingBinding.proxyAddress': this.fromNumber,  // Twilio number
          friendlyName: `Customer: ${customerName}`          // Show as "Customer: Ishita"
        });
        console.log(chalk.green(`   ✅ Customer added as SMS participant: ${participant.sid}`));
      } catch (participantError) {
        // Check if participant is bound to another conversation
        if (participantError.code === 50433 || participantError.message.includes('already exists')) {
          console.log(chalk.yellow(`   ⚠️  SMS participant binding already exists`));

          // Try to extract the old conversation SID from error message
          const match = participantError.message.match(/Conversation (CH[a-f0-9]+)/);
          if (match) {
            const oldConversationSid = match[1];
            console.log(chalk.cyan(`   🔄 Found old conversation: ${oldConversationSid}`));
            console.log(chalk.cyan(`   🗑️  Removing participant from old conversation...`));

            try {
              // Get the old conversation
              const oldConversation = await this.getConversationClient(oldConversationSid);

              // Find and remove the SMS participant from old conversation
              const oldParticipants = await oldConversation.participants.list();
              for (const p of oldParticipants) {
                if (p.messagingBinding && p.messagingBinding.address === phoneNumber) {
                  await oldConversation.participants(p.sid).remove();
                  console.log(chalk.green(`   ✅ Removed participant from old conversation`));
                  break;
                }
              }

              // Retry adding to new conversation
              console.log(chalk.cyan(`   🔄 Retrying participant creation in new conversation...`));
              const participant = await conversation.participants.create({
                'messagingBinding.address': phoneNumber,
                'messagingBinding.proxyAddress': this.fromNumber,
                friendlyName: `Customer: ${customerName}`
              });
              console.log(chalk.green(`   ✅ Customer added as SMS participant: ${participant.sid}`));
            } catch (removeError) {
              console.error(chalk.red(`   ❌ Failed to remove old binding: ${removeError.message}`));
              console.log(chalk.yellow(`   ⚠️  Continuing anyway - will attempt to send message`));
            }
          } else {
            console.log(chalk.yellow(`   ⚠️  SMS participant already exists (OK)`));
          }
        } else {
          console.error(chalk.red(`   ❌ Failed to add participant: ${participantError.message}`));
          console.log(chalk.yellow(`   ⚠️  Continuing anyway - will attempt to send message`));
        }
      }

      // Step 5: Set friendly name BEFORE sending message
      try {
        await conversation.update({
          friendlyName: `SMS: ${customerName} - ${workOrderId}`
        });
        console.log(chalk.cyan(`   📝 Set friendly name: SMS: ${customerName} - ${workOrderId}`));
      } catch (nameError) {
        console.log(chalk.yellow(`   ⚠️  Could not set friendly name: ${nameError.message}`));
      }

      // Step 6: Send message through Conversations API (will trigger SMS delivery now!)
      // Set author to show "Agent: [Agent Name]"
      await conversation.messages.create({
        body: message,
        author: `Agent: ${agentName}`  // Show as "Agent: John Doe"
      });
      console.log(chalk.green(`   ✅ Message sent to conversation`));

      // Step 7: Update work order CSV with dispatch timestamp and technician
      this.updateWorkOrderStatus(workOrderId, {
        status: 'Dispatched',
        dispatched_at: new Date().toISOString(),
        dispatched_sms_sent: 'Yes',
        technician_name: technicianName
      });

      return { success: true, interactionSid: interaction.sid, conversationSid };
    } catch (error) {
      console.error(chalk.red(`   ❌ Failed: ${error.message}`));
      return { success: false, error: error.message };
    }
  }

  // Lookup work order details for SMS response routing
  lookupWorkOrderByPhone(phoneNumber) {
    try {
      const csv = fs.readFileSync('work_orders.csv', 'utf8');
      const records = parse(csv, { columns: true });

      // Find most recent "Dispatched" order for this phone
      const orders = records
        .filter(r => r.phone_number === phoneNumber && r.status === 'Dispatched')
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

      return orders.length > 0 ? orders[0] : null;
    } catch (error) {
      console.error(chalk.red(`   ❌ Error looking up work order: ${error.message}`));
      return null;
    }
  }

  // Create Flex Interaction from inbound SMS via Interactions API
  // Note: body parameter kept for API compatibility but not used - Flex automatically captures incoming SMS
  async createFlexInteractionFromSMS(body, fromPhone, toPhone) {
    const order = this.lookupWorkOrderByPhone(fromPhone);

    if (!order) {
      console.log(chalk.yellow(`   ⚠️  No dispatched order found`));
      return null;
    }

    console.log(chalk.cyan(`   📋 Found order: ${order.work_order_id}`));

    // Step 0: Check if there's already an active conversation with this phone number
    try {
      console.log(chalk.cyan(`   🔍 Checking for existing conversation...`));
      const serviceSid = await this.getConversationsServiceSid();

      const conversations = await this.client.conversations.v1
        .services(serviceSid)
        .conversations
        .list({ limit: 100 });

      for (const conv of conversations) {
        if (conv.state !== 'active' && conv.state !== 'inactive') continue;

        try {
          const participants = await this.client.conversations.v1
            .services(serviceSid)
            .conversations(conv.sid)
            .participants
            .list();

          const smsParticipant = participants.find(p =>
            p.messagingBinding && p.messagingBinding.address === fromPhone
          );

          if (smsParticipant) {
            console.log(chalk.green(`   ✅ Found existing conversation: ${conv.sid}`));
            console.log(chalk.cyan(`   💬 Customer reply will appear automatically in Flex UI`));

            // Update participant name if needed
            try {
              if (smsParticipant.friendlyName !== `Customer: ${order.customer_name}`) {
                await this.client.conversations.v1
                  .services(serviceSid)
                  .conversations(conv.sid)
                  .participants(smsParticipant.sid)
                  .update({
                    friendlyName: `Customer: ${order.customer_name}`
                  });
                console.log(chalk.green(`   ✅ Updated participant name`));
              }
            } catch (updateErr) {
              console.log(chalk.yellow(`   ⚠️  Could not update participant name`));
            }

            return { success: true, conversationSid: conv.sid, existingConversation: true };
          }
        } catch (participantErr) {
          // Skip this conversation
          continue;
        }
      }

      console.log(chalk.cyan(`   ℹ️  No existing conversation found, creating new interaction...`));
    } catch (checkError) {
      console.log(chalk.yellow(`   ⚠️  Could not check for existing conversation: ${checkError.message}`));
      console.log(chalk.cyan(`   ℹ️  Proceeding to create new interaction...`));
    }

    try {
      // Step 1: Create Interaction (Flex auto-creates Conversation)
      const interaction = await this.client.flexApi.v1.interaction.create({
        channel: {
          type: "sms",
          initiated_by: "customer",
          participants: [{
            address: fromPhone,
            proxy_address: toPhone,
            friendly_name: `Customer: ${order.customer_name}`
          }]
        },
        routing: {
          properties: {
            workspace_sid: process.env.FLEX_WORKSPACE_SID,
            workflow_sid: process.env.FLEX_WORKFLOW_SID,
            queue_sid: process.env.FLEX_QUEUE_SID,
            worker_sid: order.last_agent_sid || undefined,
            task_channel_unique_name: "sms",
            attributes: {
              customerName: order.customer_name,
              customerAddress: fromPhone,
              work_order_id: order.work_order_id,
              work_order_status: "existing",
              type: "sms",
              direction: "inbound",
              property_address: order.property_address,
              trade: order.trade,
              status: order.status,
              last_agent_sid: order.last_agent_sid
            }
          }
        }
      });

      console.log(chalk.green(`   ✅ Interaction created: ${interaction.sid}`));

      // Step 2: Extract Conversation SID from response
      const attributes = JSON.parse(interaction.routing.properties.attributes);
      const conversationSid = attributes.conversationSid;

      console.log(chalk.cyan(`   💬 Conversation SID: ${conversationSid}`));

      // Step 3: Set friendly name on conversation
      try {
        const conversation = await this.getConversationClient(conversationSid);
        await conversation.update({
          friendlyName: `SMS Reply: ${order.customer_name} - ${order.work_order_id}`
        });
        console.log(chalk.cyan(`   📝 Set friendly name: SMS Reply: ${order.customer_name} - ${order.work_order_id}`));
      } catch (nameError) {
        console.log(chalk.yellow(`   ⚠️  Could not set friendly name: ${nameError.message}`));
      }

      // Step 4: Ensure SMS participant exists with proper friendly name
      try {
        const conversation = await this.getConversationClient(conversationSid);

        // Wait a bit for interaction to fully set up
        await new Promise(resolve => setTimeout(resolve, 2000));

        // Try to add SMS participant explicitly (in case Interactions API didn't create it properly)
        console.log(chalk.cyan(`   👤 Ensuring customer SMS participant...`));
        try {
          const participant = await conversation.participants.create({
            'messagingBinding.address': fromPhone,
            'messagingBinding.proxyAddress': toPhone,
            friendlyName: `Customer: ${order.customer_name}`
          });
          console.log(chalk.green(`   ✅ Customer added as SMS participant: ${participant.sid}`));
        } catch (participantError) {
          // Participant already exists - update its friendly name
          if (participantError.code === 50433 || participantError.message.includes('already exists')) {
            console.log(chalk.yellow(`   ⚠️  SMS participant already exists, updating name...`));

            // Find and update the existing participant
            const participants = await conversation.participants.list();
            const smsParticipant = participants.find(p =>
              p.messagingBinding && p.messagingBinding.address === fromPhone
            );

            if (smsParticipant) {
              await conversation.participants(smsParticipant.sid).update({
                friendlyName: `Customer: ${order.customer_name}`
              });
              console.log(chalk.green(`   ✅ Updated customer participant name: Customer: ${order.customer_name}`));
            } else {
              console.log(chalk.yellow(`   ⚠️  SMS participant not found`));
            }
          } else {
            console.error(chalk.red(`   ❌ Failed to add participant: ${participantError.message}`));
          }
        }
      } catch (error) {
        console.log(chalk.yellow(`   ⚠️  Could not ensure participant: ${error.message}`));
      }

      console.log(chalk.green(`   ✅ Task created - customer's SMS will appear in Flex UI automatically`));

      return { success: true, interaction, conversationSid };
    } catch (error) {
      console.error(chalk.red(`   ❌ Failed: ${error.message}`));
      return null;
    }
  }
}

module.exports = SMSHandler;
