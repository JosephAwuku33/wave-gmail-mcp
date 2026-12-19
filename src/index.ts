import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { AuthService } from "./auth.js";
import { GmailService } from "./gmail.js";
import { CustomerStore } from "./store.js";
import { UploadServer, parseCustomerFile } from "./upload.js";
import * as fs from "fs/promises";
import { TOOLS_DEFINITIONS, PROMPTS_DEFINITIONS } from "./tools.js"; // Define your tool schemas in a separate file

class GmailMCPServer {
  private server: Server;
  private auth: AuthService;
  private store: CustomerStore;
  private gmail: GmailService | null = null;
  private uploadServer: UploadServer;

  constructor() {
    this.server = new Server(
      { name: "gmail-mcp", version: "1.0.0" },
      {
        capabilities: { resources: {}, tools: {}, prompts: {} },
      }
    );

    this.auth = new AuthService();
    this.store = new CustomerStore();
    this.uploadServer = new UploadServer(this.store);

    // Initialize Logic
    this.init();
  }

  async init() {
    const hasTokens = await this.auth.loadTokens();
    if (hasTokens) {
      this.gmail = new GmailService(this.auth.getClient());
      // console.log("Tokens loaded. Gmail ready.");
    } else {
      // console.error(" No tokens found. Please use 'authenticate_gmail' tool.");
    }

    this.setupHandlers();
  }

  setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS_DEFINITIONS,
    }));

    this.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: PROMPTS_DEFINITIONS,
    }));

    this.server.setRequestHandler(GetPromptRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      if (name === "compose_bulk_email") {
        const purpose = args?.purpose;
        if (!purpose)
          throw new McpError(ErrorCode.InvalidParams, "purpose is required");
        const tone = args?.tone || "professional";
        const columns = Object.keys(this.store.getAll()[0] || {});
        const placeholders = columns.length
          ? `The uploaded customer data has these columns, usable as placeholders: ${columns
              .map((c) => `{${c}}`)
              .join(", ")}.`
          : "No customer data is uploaded yet; use {name} and {email} as placeholders.";
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: `Write a personalized bulk email template. Purpose: ${purpose}. Tone: ${tone}. ${placeholders} Give a subject line and a plain-text body, written so it reads naturally once the placeholders are filled in. Do not send it; show it to me first.`,
              },
            },
          ],
        };
      }

      if (name === "analyze_email_engagement") {
        return {
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: "Analyze my email engagement. Use the gmail://sent and gmail://inbox resources (or search_emails) to look at recent activity: who I email most, who replies to me, which senders I receive the most from, and any messages that seem to be waiting on a reply from me. Summarize the patterns and suggest follow-ups.",
              },
            },
          ],
        };
      }

      throw new McpError(ErrorCode.InvalidParams, `Unknown prompt: ${name}`);
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      // Auth Tools
      if (name === "authenticate_gmail") {
        const useManual = args?.useManualFlow as boolean;
        const result = await this.auth.startAuthFlow(useManual);
        if (useManual) {
          return {
            content: [{ type: "text", text: `Please authorize here: ${result}` }],
          };
        }
        // Automatic flow already exchanged the code and saved tokens
        this.gmail = new GmailService(this.auth.getClient());
        return {
          content: [{ type: "text", text: "Authentication successful!" }],
        };
      }

      if (name === "complete_authentication") {
        await this.auth.exchangeCode(args?.code as string);
        this.gmail = new GmailService(this.auth.getClient());
        return {
          content: [{ type: "text", text: "Authentication successful!" }],
        };
      }

      // Upload Tools
      if (name === "start_upload_server") {
        const url = await this.uploadServer.start(
          (args?.port as number) || 8080
        );
        return {
          content: [{ type: "text", text: `Upload server running at ${url}` }],
        };
      }

      if (name === "upload_customer_data") {
        const filePath = args?.filePath as string;
        if (!filePath)
          throw new McpError(ErrorCode.InvalidParams, "filePath is required");
        const buffer = await fs.readFile(filePath);
        const customers = parseCustomerFile(
          buffer,
          (args?.emailColumn as string) || "email"
        );
        await this.store.save(customers);
        const columns = Object.keys(customers[0] || {}).join(", ");
        return {
          content: [
            {
              type: "text",
              text: `Loaded ${customers.length} customers from ${filePath}. Columns: ${columns || "(none)"}`,
            },
          ],
        };
      }

      // Gmail Tools (Require Auth)
      if (!this.gmail)
        throw new McpError(ErrorCode.InvalidRequest, "Gmail not authenticated");

      if (name === "send_email") {
        await this.gmail.sendEmail(
          args?.to as string,
          args?.subject as string,
          args?.body as string
        );
        return { content: [{ type: "text", text: "Sent!" }] };
      }

      if (name === "send_bulk_email") {
        const customers = this.store.getAll();
        if (!customers.length) throw new Error("No customer data loaded");

        let sent = 0;
        for (const cx of customers) {
          // Simple interpolation
          let body = args?.body as string;
          Object.keys(cx).forEach(
            (k) => (body = body.replace(`{${k}}`, cx[k]))
          );

          await this.gmail.sendEmail(cx.email, args?.subject as string, body);
          sent++;
        }
        return {
          content: [
            { type: "text", text: `Bulk email sent to ${sent} recipients.` },
          ],
        };
      }

      if (name === "search_emails") {
        const res = await this.gmail.searchEmails(
          args?.query as string,
          (args?.maxResults as number) || 10
        );
        const text = res.length
          ? JSON.stringify(res, null, 2)
          : `No emails found for query: ${args?.query}`;
        return {
          content: [{ type: "text", text }],
        };
      }

      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    });

    // Implement Resource Handlers (List/Read) similar to original...
    // List available resources
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => {
      if (!this.gmail) {
        return { resources: [] };
      }

      return {
        resources: [
          {
            uri: "gmail://inbox",
            mimeType: "application/json",
            name: "Gmail Inbox",
            description: "Access your Gmail inbox messages",
          },
          {
            uri: "gmail://sent",
            mimeType: "application/json",
            name: "Gmail Sent",
            description: "Access your sent Gmail messages",
          },
          {
            uri: "gmail://labels",
            mimeType: "application/json",
            name: "Gmail Labels",
            description: "List all Gmail labels",
          },
          {
            uri: "gmail://customer-data",
            mimeType: "application/json",
            name: "Customer Data",
            description: "Uploaded customer data from CSV/XLSX files",
          },
        ],
      };
    });

    // Read resource content
    this.server.setRequestHandler(
      ReadResourceRequestSchema,
      async (request) => {
        const uri = request.params.uri.toString();

        if (!this.gmail && !uri.includes("customer-data")) {
          throw new McpError(
            ErrorCode.InvalidRequest,
            "Gmail not authenticated. Please authenticate first."
          );
        }

        if (uri === "gmail://inbox") {
          const messages = await this.gmail?.getMessages("INBOX");
          return {
            contents: [
              {
                uri: request.params.uri,
                mimeType: "application/json",
                text: JSON.stringify(messages, null, 2),
              },
            ],
          };
        }

        if (uri === "gmail://sent") {
          const messages = await this.gmail?.getMessages("SENT");
          return {
            contents: [
              {
                uri: request.params.uri,
                mimeType: "application/json",
                text: JSON.stringify(messages, null, 2),
              },
            ],
          };
        }

        if (uri === "gmail://labels") {
          const labels = await this.gmail?.getLabels();
          return {
            contents: [
              {
                uri: request.params.uri,
                mimeType: "application/json",
                text: JSON.stringify(labels, null, 2),
              },
            ],
          };
        }

        if (uri === "gmail://customer-data") {
          return {
            contents: [
              {
                uri: request.params.uri,
                mimeType: "application/json",
                text: JSON.stringify(this.store.getAll(), null, 2),
              },
            ],
          };
        }

        throw new McpError(
          ErrorCode.InvalidRequest,
          `Unknown resource: ${uri}`
        );
      }
    );
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }
}

const server = new GmailMCPServer();
server.run().catch(console.error);
