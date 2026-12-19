import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import * as fs from "fs/promises";
import * as path from "path";
import * as http from "http";
import { parse } from "url";
import open from "open";
import { CONFIG, ROOT_DIR } from "./config.js";

// Use absolute path for tokens
const TOKEN_PATH = path.join(ROOT_DIR, ".gmail-tokens.json");

export class AuthService {
  private oauth2Client: OAuth2Client;
  private callbackServer: http.Server | null = null;

  constructor() {
    this.oauth2Client = new google.auth.OAuth2(
      CONFIG.GOOGLE_CLIENT_ID,
      CONFIG.GOOGLE_CLIENT_SECRET,
      CONFIG.REDIRECT_URI || "http://localhost:3000/oauth2callback"
    );
  }

  getClient(): OAuth2Client {
    return this.oauth2Client;
  }

  private async readSavedTokens(): Promise<Record<string, any> | null> {
    try {
      return JSON.parse(await fs.readFile(TOKEN_PATH, "utf-8"));
    } catch {
      return null;
    }
  }

  async loadTokens(): Promise<boolean> {
    const tokens = await this.readSavedTokens();
    if (!tokens) return false;
    this.oauth2Client.setCredentials(tokens);
    return true;
  }

  async startAuthFlow(useManual: boolean): Promise<string> {
    const authUrl = this.oauth2Client.generateAuthUrl({
      access_type: "offline",
      // Always show the consent screen so Google returns a refresh token,
      // even when the user has signed in before
      prompt: "consent",
      scope: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/gmail.modify",
      ],
    });

    if (useManual) return authUrl;

    // Open browser and wait for callback
    await open(authUrl);
    return await this.waitForCallback();
  }

  private waitForCallback(): Promise<string> {
    // A previous attempt may still be waiting; free its port first
    this.callbackServer?.close();

    // Listen on the port Google redirects to (from GOOGLE_REDIRECT_URI)
    const port =
      Number(new URL(CONFIG.REDIRECT_URI).port) || CONFIG.OAUTH_PORT;

    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        server.close();
        if (this.callbackServer === server) this.callbackServer = null;
        if (err) reject(err);
        else resolve("Authentication complete.");
      };

      const server = http.createServer(async (req, res) => {
        const parsedUrl = parse(req.url || "", true);
        if (parsedUrl.pathname !== "/oauth2callback") {
          res.writeHead(404);
          res.end();
          return;
        }

        const { code, error } = parsedUrl.query;
        if (error) {
          res.end(`Authentication failed: ${error}. You can close this tab.`);
          finish(new Error(`Google sign-in failed: ${error}`));
          return;
        }
        if (!code) {
          res.writeHead(400);
          res.end("Missing authorization code.");
          return;
        }

        try {
          await this.exchangeCode(code as string);
          res.end("Authentication successful! You can close this tab.");
          finish();
        } catch (e: any) {
          res.end("Authentication failed. You can close this tab.");
          finish(new Error(`Could not complete sign-in: ${e.message}`));
        }
      });

      const timer = setTimeout(
        () =>
          finish(
            new Error(
              "Timed out after 5 minutes waiting for Google sign-in. Run authenticate_gmail again."
            )
          ),
        5 * 60 * 1000
      );

      server.on("error", (e) =>
        finish(
          new Error(`Could not start sign-in server on port ${port}: ${e.message}`)
        )
      );
      server.listen(port, "127.0.0.1");
      this.callbackServer = server;
    });
  }

  async exchangeCode(code: string): Promise<void> {
    const { tokens } = await this.oauth2Client.getToken(code);
    // Google only sends a refresh token on first consent; keep the old one
    // rather than overwriting it with nothing
    if (!tokens.refresh_token) {
      const saved = await this.readSavedTokens();
      if (saved?.refresh_token) tokens.refresh_token = saved.refresh_token;
    }
    this.oauth2Client.setCredentials(tokens);
    await fs.writeFile(TOKEN_PATH, JSON.stringify(tokens, null, 2));
  }
}
