/**
 * Keeps the demo AI budget's inventory true: where the server can reach a
 * billable AI provider, and that each such place is either under the budget
 * guard or switched off in the demo environment. A new provider path that is
 * neither makes this fail.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import {
  DEMO_AI_DAILY_LIMIT_MAX,
  DEMO_FORBIDDEN_ENV_VARS,
  demoAiDailyLimit,
  demoEnvironmentConfigProblems,
} from '../services/demoEnvironment';

const SERVER = path.resolve(__dirname, '..');
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sources(full);
    return full.endsWith('.ts') ? [full] : [];
  });
const FILES = sources(SERVER).map((file) => ({ file: path.relative(SERVER, file), text: readFileSync(file, 'utf8') }));
const filesMatching = (pattern: RegExp) => FILES.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

describe('where the server can reach a billable AI provider', () => {
  it('the model client is constructed in exactly one place', () => {
    expect(filesMatching(/new (Anthropic|AnthropicBedrock)\(/)).toEqual(['services/aiProvider.ts']);
  });

  it('nothing talks to Bedrock except through that client', () => {
    expect(filesMatching(/@aws-sdk\/client-bedrock/)).toEqual([]);
    expect(filesMatching(/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com/)).toEqual([]);
  });

  it('nothing replaces a method on the provider library: no startup patch anywhere', () => {
    expect(filesMatching(/BaseAnthropic/)).toEqual([]);
    expect(filesMatching(/\.prototype\.request\b|prototype\s*\)?\.request\s*=/)).toEqual([]);
    expect(filesMatching(/installDemoAiBudgetGuard|demoAiBudgetGuardInstalled/)).toEqual([]);
    // The budget module no longer imports the provider library at all.
    const budget = FILES.find(({ file }) => file === 'services/demoAiBudget.ts')!.text;
    expect(budget).not.toMatch(/@anthropic-ai/);
  });

  it('the startup file has nothing about the AI budget: it is identical in every environment', () => {
    const index = FILES.find(({ file }) => file === 'index.ts')!.text;
    expect(index).not.toMatch(/demoAiBudget|AiBudget/);
  });

  describe('the provider factory', () => {
    const factory = FILES.find(({ file }) => file === 'services/aiProvider.ts')!.text;
    const body = factory.slice(factory.indexOf('export function createAiClient'));
    const demoStart = body.indexOf('if (isDemoEnvironment()) {');
    const rest = body.indexOf('  if (useBedrock()) {\n    const bedrock = new AnthropicBedrock({\n      awsRegion');
    const demoBranch = body.slice(demoStart, rest);

    it('the demo branch comes first and always ends in a return or a throw', () => {
      expect(demoStart).toBeGreaterThan(0);
      expect(rest).toBeGreaterThan(demoStart);
      expect(demoBranch).toMatch(/throw new Error\('The demo environment sends model requests through Bedrock only'\)/);
      expect(demoBranch.trimEnd().endsWith('}')).toBe(true);
      expect(demoBranch).toMatch(/return wrapWithModelMapping\(bedrock\) as unknown as Anthropic;\n  \}\n$/);
    });

    it('the demo client is built with the budgeted transport and the library re-sends off, and with nothing else', () => {
      expect(demoBranch).toMatch(/new AnthropicBedrock\(\{\n\s+awsRegion: process\.env\.AWS_REGION \|\| 'us-east-1',\n\s+maxRetries: 0,\n\s+fetch: demoBudgetedFetch,\n\s+\}\)/);
      expect(demoBranch.match(/new Anthropic/g)).toHaveLength(1); // the Bedrock one; no first-party client in demo
    });

    it('the transport takes a unit before it sends, and has no path that sends without one', () => {
      const transport = factory.slice(factory.indexOf('const demoBudgetedFetch'), factory.indexOf('export function createAiClient'));
      expect(transport.replace(/\s+/g, ' ')).toContain('=> { await admitDemoAiCall(); return globalThis.fetch(...args); };');
      expect(transport.match(/fetch\(/g)).toHaveLength(1);
      expect(transport).not.toMatch(/catch|try/);
    });

    it('the construction used outside the demo environment is the text it was before', () => {
      expect(body.slice(rest)).toBe(
        [
          '  if (useBedrock()) {',
          '    const bedrock = new AnthropicBedrock({',
          "      awsRegion: process.env.AWS_REGION || 'us-east-1',",
          '    });',
          '    return wrapWithModelMapping(bedrock) as unknown as Anthropic;',
          '  }',
          '  return new Anthropic({',
          '    apiKey: opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? process.env.CLAUDE_API_KEY,',
          '  });',
          '}',
          '',
        ].join('\n'),
      );
    });
  });

  it('every other AI provider path is one of these, each behind a setting the demo environment refuses', () => {
    const others: Record<string, { files: string[]; pattern: RegExp; setting: string }> = {
      openai: { pattern: /from ['"]openai['"]|import\(['"]openai['"]\)/, files: ['routes/clinical.ts', 'services/voiceService.ts'], setting: 'OPENAI_API_KEY' },
      elevenlabs: { pattern: /api\.elevenlabs\.io/, files: ['services/textToSpeechService.ts'], setting: 'ELEVENLABS_API_KEY' },
      polly: { pattern: /@aws-sdk\/client-polly/, files: ['services/awsPollyService.ts'], setting: 'TTS_PROVIDER' },
      transcribe: { pattern: /@aws-sdk\/client-transcribe/, files: ['services/awsTranscribeService.ts'], setting: 'VOICE_PROVIDER' },
    };
    for (const { pattern, files, setting } of Object.values(others)) {
      expect(filesMatching(pattern)).toEqual(files);
      expect([...DEMO_FORBIDDEN_ENV_VARS]).toContain(setting);
    }
    // Polly and Transcribe are only reached through these two switches.
    const usersOf = (module: string) => filesMatching(new RegExp(`from ['"]\\./${module}['"]`));
    expect(usersOf('awsPollyService')).toEqual(['services/textToSpeechService.ts']);
    expect(usersOf('awsTranscribeService')).toEqual(['services/voiceService.ts']);
    const tts = FILES.find(({ file }) => file === 'services/textToSpeechService.ts')!.text;
    const voice = FILES.find(({ file }) => file === 'services/voiceService.ts')!.text;
    expect(tts).toMatch(/process\.env\.TTS_PROVIDER \|\| ""\)\.toLowerCase\(\) === "aws"/);
    expect(voice).toMatch(/process\.env\.VOICE_PROVIDER \|\| ""\)\.toLowerCase\(\) === "aws"/);
    expect([...DEMO_FORBIDDEN_ENV_VARS]).toContain('TRANSCRIBE_SCRATCH_BUCKET');
  });

  it('no other AI or speech SDK is imported anywhere', () => {
    expect(
      filesMatching(/from ['"](@google\/generative-ai|@google-cloud\/[a-z-]*(speech|ai)[a-z-]*|cohere-ai|@mistralai\/[a-z-]+|replicate|groq-sdk|@deepgram\/sdk|assemblyai|@aws-sdk\/client-(textract|comprehend[a-z]*|rekognition|sagemaker-runtime))['"]/),
    ).toEqual([]);
  });
});

describe('the limit setting', () => {
  const env = (value?: string) => ({ DEMO_AI_DAILY_LIMIT: value }) as NodeJS.ProcessEnv;

  it('is 50 when unset or blank', () => {
    expect(DEMO_AI_DAILY_LIMIT_MAX).toBe(50);
    expect(demoAiDailyLimit(env())).toBe(50);
    expect(demoAiDailyLimit(env('  '))).toBe(50);
  });

  it('can be lowered, never raised', () => {
    expect(demoAiDailyLimit(env('0'))).toBe(0);
    expect(demoAiDailyLimit(env('10'))).toBe(10);
    expect(demoAiDailyLimit(env('50'))).toBe(50);
    for (const bad of ['51', '500', '99999', '-1', '5.5', '1e1', 'ten', '0x10', '+5']) {
      expect(demoAiDailyLimit(env(bad)), bad).toBeNull();
    }
  });

  it('an unusable value stops a demo start', () => {
    const base = {
      NODE_ENV: 'production',
      DEMO_ENVIRONMENT: 'true',
      DEMO_DATABASE_HOST: 'demo-db.example.test',
      DATABASE_URL: 'postgresql://u:p@demo-db.example.test:5432/app?sslmode=require',
      AI_PROVIDER: 'bedrock',
      APP_URL: 'https://demo.therapybillai.com',
      ALLOWED_ORIGINS: 'https://demo.therapybillai.com',
    } as NodeJS.ProcessEnv;
    const about = (value: string) => demoEnvironmentConfigProblems({ ...base, DEMO_AI_DAILY_LIMIT: value }).filter((p) => p.includes('DEMO_AI_DAILY_LIMIT'));
    expect(about('25')).toEqual([]);
    expect(about('500')).toEqual(['DEMO_AI_DAILY_LIMIT must be a whole number from 0 to 50 in the demo environment']);
  });

  it.each(['TTS_PROVIDER', 'VOICE_PROVIDER', 'TRANSCRIBE_SCRATCH_BUCKET'])('%s stops a demo start', (name) => {
    expect(
      demoEnvironmentConfigProblems({
        NODE_ENV: 'production', DEMO_ENVIRONMENT: 'true', DEMO_DATABASE_HOST: 'demo-db.example.test',
        DATABASE_URL: 'postgresql://u:p@demo-db.example.test:5432/app?sslmode=require', AI_PROVIDER: 'bedrock',
        APP_URL: 'https://demo.therapybillai.com', ALLOWED_ORIGINS: 'https://demo.therapybillai.com', [name]: 'aws',
      } as NodeJS.ProcessEnv),
    ).toContain(`${name} must not be set in the demo environment`);
  });
});
