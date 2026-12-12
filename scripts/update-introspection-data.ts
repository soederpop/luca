/**
 * Generates per-container introspection metadata files.
 *
 * Each container type gets its own generated file containing only the
 * metadata relevant to that environment:
 *
 * - generated.node.ts: node features + servers
 * - generated.web.ts: web features
 * - generated.agi.ts: node features + servers + agi features
 */
import '../src/introspection/scan.js';
import { introspectionTargets } from '../src/introspection/targets.js';
import { NodeContainer } from '../src/node/container.js';

async function main() {
  const container = new NodeContainer();

  for (const target of introspectionTargets) {
    console.log(`\n📦 Generating ${target.name} introspection data...`);
    console.log(`   📁 Sources: ${target.src.join(', ')}`);
    console.log(`   📄 Output: ${target.outputPath}`);

    const scanner = container.feature('introspectionScanner', {
      src: target.src,
      outputPath: target.outputPath,
    });

    scanner.on('scanCompleted', (data) => {
      console.log(`   ✅ Found ${data.results} helpers in ${data.files} files (${data.duration}ms)`);
    });

    await scanner.scan();
    await scanner.generateRegistryScript();

    console.log(`   📝 Wrote ${target.outputPath}`);
  }

  console.log('\n✨ All introspection data generated.');
}

main().catch(console.error);
