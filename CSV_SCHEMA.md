# Work Orders CSV Schema

## File Location
`work_orders.csv`

## Field Definitions

### ✅ REQUIRED FIELDS (Cannot be empty)

| Field | Type | Example | Description |
|-------|------|---------|-------------|
| `work_order_id` | String | `WO-001` | Unique identifier for work order |
| `phone_number` | String | `+16179093415` | Customer phone in E.164 format |
| `customer_name` | String | `Ishita` | Customer's full name |
| `gender` | String | `female` or `male` | Gender for avatar selection |
| `property_address` | String | `1846 Briar Vista Way` | Full property address |
| `issue_summary` | String | `Leaking faucet` | Brief description of issue |
| `trade` | String | `Plumbing`, `HVAC`, `Electrical`, or `General` | Work order trade type |
| `status` | String | `Submitted`, `Dispatched`, or `Completed` | Current status |
| `emergency` | Boolean | `true` or `false` | Emergency priority flag |
| `created_at` | ISO 8601 | `2026-03-23T12:00:00Z` | When work order was created |

### ⚪ OPTIONAL FIELDS (Can be empty)

| Field | Type | Example | Description |
|-------|------|---------|-------------|
| `last_agent_sid` | String | `WK9cb266c2bc5d0c202689f828577e53d1` | Twilio worker SID of last agent |
| `known_agent` | String | `WK9cb266c2bc5d0c202689f828577e53d1` | Twilio worker SID of assigned agent |
| `submitted_at` | ISO 8601 | `2026-03-23T12:00:00Z` | When customer submitted request |
| `dispatched_at` | ISO 8601 | `2026-03-23T14:00:00Z` | When technician was dispatched |
| `dispatched_sms_sent` | String | `Yes` or `No` | Whether dispatch SMS was sent |
| `completed_at` | ISO 8601 | `2026-03-23T16:00:00Z` | When work was completed |
| `resolution_notes` | String | `Fixed leaky valve` | Technician's completion notes |
| `technician_name` | String | `Adam` | Name of assigned technician |

## Important Notes

### Column Count
- CSV must have exactly **18 columns** (all fields above)
- Empty optional fields must still have commas as placeholders
- **Correct**: `WO-001,+15551234567,John,male,123 St,Issue,Plumbing,Submitted,false,2026-03-23T12:00:00Z,,,,,,,`
- **Wrong**: `WO-001,+15551234567,John,male,123 St,Issue,Plumbing,Submitted,false,2026-03-23T12:00:00Z` ❌ Missing trailing commas

### Field Validation
- **gender**: Must be exactly `male` or `female` (lowercase)
- **trade**: Must be one of: `Plumbing`, `HVAC`, `Electrical`, `General` (case-sensitive)
- **status**: Must be one of: `Submitted`, `Dispatched`, `Completed` (case-sensitive)
- **emergency**: Must be exactly `true` or `false` (lowercase)
- **phone_number**: Must include country code (e.g., `+1` for US)
- **Dates**: Must be ISO 8601 format with timezone (`YYYY-MM-DDTHH:MM:SSZ`)

### Common Mistakes to Avoid

❌ **Missing gender field**
```csv
WO-001,+15551234567,John,,123 Main St,...  # Empty gender - will be rejected
```

✅ **Correct**
```csv
WO-001,+15551234567,John,male,123 Main St,...
```

❌ **Missing trailing commas**
```csv
WO-001,+15551234567,John,male,123 St,Issue,Plumbing,Submitted,false,2026-03-23T12:00:00Z
```

✅ **Correct** (17 columns, so 6 trailing commas for empty optional fields)
```csv
WO-001,+15551234567,John,male,123 St,Issue,Plumbing,Submitted,false,2026-03-23T12:00:00Z,,,,,,,
```

❌ **Wrong date format**
```csv
created_at: 03/23/2026 12:00 PM  # Wrong format
```

✅ **Correct**
```csv
created_at: 2026-03-23T12:00:00Z
```

## Adding New Customers

### Step 1: Copy template
Use `work_orders_template.csv` as a starting point

### Step 2: Fill required fields
```csv
WO-010,+15551234567,Jane Doe,female,789 Oak Street,Broken AC,HVAC,Submitted,true,2026-03-23T10:00:00Z,,,2026-03-23T10:00:00Z,,,,,
```

### Step 3: Add trailing commas
Count columns - you need exactly 18 total. If only 10 fields have data, add 8 trailing commas.

### Step 4: Validate
After adding to CSV, check server logs for validation warnings:
```
⚠️  Line 11: Missing required fields: gender, property_address
```

### Step 5: Restart backend
```bash
pkill -f "node server.js"
node server.js
```

## Quick Reference Template

```csv
work_order_id,phone_number,customer_name,gender,property_address,issue_summary,trade,status,emergency,created_at,last_agent_sid,known_agent,submitted_at,dispatched_at,dispatched_sms_sent,completed_at,resolution_notes,technician_name
WO-XXX,+1XXXXXXXXXX,Full Name,male,Full Address,Issue Description,Plumbing,Submitted,false,2026-03-23T12:00:00Z,,,2026-03-23T12:00:00Z,,,,,
```

Replace:
- `WO-XXX` → Unique ID (e.g., `WO-010`, `WO-011`)
- `+1XXXXXXXXXX` → Phone with country code
- `Full Name` → Customer name
- `male` → `male` or `female`
- `Full Address` → Property address
- `Issue Description` → Brief issue summary
- `Plumbing` → `Plumbing`, `HVAC`, `Electrical`, or `General`
- `Submitted` → Current status
- `false` → `true` if emergency, `false` if not
- `2026-03-23T12:00:00Z` → Current timestamp in ISO format

## Validation Errors

The backend validates every record on load. Check server console for warnings:

```
✅ Found 9 work orders
⚠️  Skipped 2 invalid record(s) with missing required fields
```

If you see warnings, review the CSV for:
1. Missing required fields (empty cells)
2. Wrong column count (missing commas)
3. Invalid values (wrong trade/status names)
