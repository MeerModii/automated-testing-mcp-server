import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import OpenAI from "openai";
import { readdirSync, readFileSync, statSync, realpathSync } from 'fs';
import { join, resolve } from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import dotenv from "dotenv";
import winston from "winston";
import NodeCache from "node-cache";

dotenv.config();

const execAsync = promisify(exec);

// Initialize OpenAI
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

// Configuration
const CONFIG = {
  maxFileSize: 1024 * 1024, // 1MB
  maxScanDepth: 10,
  rateLimitWindow: 60000, // 1 minute
  rateLimitMax: 10, // 10 requests per minute
  cacheTTL: 3600, // 1 hour
  allowedPaths: process.env.ALLOWED_PATHS ? process.env.ALLOWED_PATHS.split(',') : [],
};

// Logger setup
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'automated-testing-suite' },
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      )
    }),
    new winston.transports.File({ filename: 'logs/error.log', level: 'error' }),
    new winston.transports.File({ filename: 'logs/combined.log' }),
  ],
});

// Cache setup
const cache = new NodeCache({ stdTTL: CONFIG.cacheTTL });

// Rate limiting
const requestCounts = new Map<string, { count: number; resetTime: number }>();

// Input validation schemas
const ScanCodebaseSchema = z.object({
  path: z.string().min(1).max(500),
});

const GenerateTestsSchema = z.object({
  functionsData: z.array(z.object({
    name: z.string().min(1).max(100),
    code: z.string().max(10000),
  })).max(50),
  language: z.enum(['javascript', 'typescript', 'python']),
});

const RunTestsSchema = z.object({
  testFiles: z.array(z.string().min(1).max(500)).max(20),
});

const ListToolsRequestSchema = z.object({
  method: z.literal("tools/list"),
});

const CallToolRequestSchema = z.object({
  method: z.literal("tools/call"),
  params: z.object({
    name: z.string(),
    arguments: z.any(),
  }),
});

// Rate limiting function
function checkRateLimit(clientId: string = 'default'): boolean {
  const now = Date.now();
  const clientData = requestCounts.get(clientId) || { count: 0, resetTime: now + CONFIG.rateLimitWindow };

  if (now > clientData.resetTime) {
    clientData.count = 1;
    clientData.resetTime = now + CONFIG.rateLimitWindow;
  } else {
    clientData.count++;
  }

  requestCounts.set(clientId, clientData);
  return clientData.count <= CONFIG.rateLimitMax;
}

// Security: Validate path access
function isPathAllowed(path: string): boolean {
  const resolvedPath = resolve(path);
  return CONFIG.allowedPaths.length === 0 || CONFIG.allowedPaths.some(allowed => resolvedPath.startsWith(resolve(allowed)));
}

// Enhanced codebase scanner
async function scanCodebase(dir: string): Promise<{ name: string; code: string; file: string; line: number }[]> {
  const functions: { name: string; code: string; file: string; line: number }[] = [];
  const scannedFiles = new Set<string>();

  async function scanDir(currentDir: string, depth = 0): Promise<void> {
    if (depth > CONFIG.maxScanDepth) {
      logger.warn(`Max scan depth reached at ${currentDir}`);
      return;
    }

    try {
      const files = readdirSync(currentDir);
      for (const file of files) {
        const fullPath = join(currentDir, file);
        const stat = statSync(fullPath);

        if (stat.isDirectory() && !file.startsWith('.') && file !== 'node_modules' && file !== 'build' && file !== 'dist') {
          await scanDir(fullPath, depth + 1);
        } else if (stat.isFile() && (file.endsWith('.js') || file.endsWith('.ts') || file.endsWith('.py'))) {
          if (scannedFiles.has(fullPath)) continue;
          scannedFiles.add(fullPath);

          if (stat.size > CONFIG.maxFileSize) {
            logger.warn(`Skipping large file: ${fullPath} (${stat.size} bytes)`);
            continue;
          }

          const content = readFileSync(fullPath, 'utf-8');
          const lines = content.split('\n');

          // Regex for functions in JS/TS and Python
          const regex = /(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:\([^)]*\)\s*=>|function)|def\s+(\w+)\s*\()/g;
          let match;
          while ((match = regex.exec(content)) !== null) {
            const name = match[1] || match[2] || match[3];
            if (name) {
              const start = match.index;
              const lineNumber = content.substring(0, start).split('\n').length;

              // Find end of function (improved heuristic)
              let end = content.length;
              const nextMatch = regex.exec(content);
              if (nextMatch) {
                end = nextMatch.index;
              } else {
                // Find closing brace or end of file
                const braceMatch = content.indexOf('}', start);
                if (braceMatch !== -1) end = braceMatch + 1;
              }

              const code = content.slice(start, end).trim();
              functions.push({ name, code, file: fullPath, line: lineNumber });
            }
          }
        }
      }
    } catch (error) {
      logger.error(`Error scanning ${currentDir}:`, error);
    }
  }

  await scanDir(dir);
  logger.info(`Scanned ${scannedFiles.size} files, found ${functions.length} functions`);
  return functions;
}

// AI test generation with caching
async function generateTests(functionsData: { name: string; code: string }[], language: string): Promise<string> {
  const cacheKey = `tests_${language}_${JSON.stringify(functionsData).slice(0, 100)}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    logger.info('Returning cached test results');
    return cached as string;
  }

  const prompt = `Generate comprehensive unit tests for the following ${language} functions. Each function is provided with its code. Use Jest framework for JavaScript/TypeScript or appropriate framework for other languages. Include edge cases, error handling, and mock dependencies if needed. Ensure tests are production-ready.

${functionsData.map(f => `Function: ${f.name}\nCode:\n${f.code}\n`).join('\n---\n')}`;

  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4",
      messages: [{ role: "user", content: prompt }],
      max_tokens: 3000,
      temperature: 0.3,
    });
    const generatedTests = response.choices[0].message.content || "No tests generated";
    cache.set(cacheKey, generatedTests);
    logger.info('Generated new tests and cached them');
    return generatedTests;
  } catch (error) {
    logger.error('Error generating tests:', error);
    throw new Error('Failed to generate tests');
  }
}

// Server setup
const server = new Server({
  name: "automated-testing-suite",
  version: "2.0.0",
});

// Health check tool
server.setRequestHandler(z.object({ method: z.literal("tools/list") }), async () => {
  return {
    tools: [
      {
        name: "scan_codebase",
        description: "Scan the codebase to identify functions and classes with security validation",
        inputSchema: ScanCodebaseSchema.shape,
      },
      {
        name: "generate_tests",
        description: "Generate comprehensive unit tests using AI with caching",
        inputSchema: GenerateTestsSchema.shape,
      },
      {
        name: "run_tests",
        description: "Execute test files with proper error handling",
        inputSchema: RunTestsSchema.shape,
      },
      {
        name: "health_check",
        description: "Check server health and status",
        inputSchema: z.object({}).shape,
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const clientId = request.params.arguments?.clientId || 'default';

  if (!checkRateLimit(clientId)) {
    logger.warn(`Rate limit exceeded for client ${clientId}`);
    return { content: [{ type: "text", text: "Rate limit exceeded. Please try again later." }] };
  }

  try {
    if (request.params.name === "scan_codebase") {
      const validated = ScanCodebaseSchema.parse(request.params.arguments);
      if (!isPathAllowed(validated.path)) {
        logger.warn(`Access denied to path: ${validated.path}`);
        return { content: [{ type: "text", text: "Access denied to specified path." }] };
      }
      const functions = await scanCodebase(validated.path);
      return { content: [{ type: "text", text: JSON.stringify(functions) }] };

    } else if (request.params.name === "generate_tests") {
      const validated = GenerateTestsSchema.parse(request.params.arguments);
      const generatedTests = await generateTests(validated.functionsData, validated.language);
      return { content: [{ type: "text", text: generatedTests }] };

    } else if (request.params.name === "run_tests") {
      const validated = RunTestsSchema.parse(request.params.arguments);
      const { stdout, stderr } = await execAsync(`npx jest ${validated.testFiles.join(' ')} --passWithNoTests --verbose`);
      return { content: [{ type: "text", text: `Test Results:\n${stdout}\n${stderr}` }] };

    } else if (request.params.name === "health_check") {
      const health = {
        status: "healthy",
        timestamp: new Date().toISOString(),
        version: "2.0.0",
        cache: {
          keys: cache.keys().length,
          stats: cache.getStats(),
        },
        rateLimit: {
          activeClients: requestCounts.size,
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(health, null, 2) }] };
    }

    return { content: [{ type: "text", text: "Unknown tool" }] };
  } catch (error) {
    logger.error('Tool execution error:', error);
    return { content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}` }] };
  }
});

// Graceful shutdown
process.on('SIGINT', () => {
  logger.info('Received SIGINT, shutting down gracefully');
  cache.flushAll();
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.info('Received SIGTERM, shutting down gracefully');
  cache.flushAll();
  process.exit(0);
});

async function main() {
  logger.info('Starting Automated Testing Suite MCP Server v2.0.0');
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("Server connected and running on stdio");
}

main().catch((error) => {
  logger.error("Fatal error in main():", error);
  process.exit(1);
});
