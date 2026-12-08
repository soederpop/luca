import { Feature } from '../feature.js';
import type { HelperIntrospection, MethodIntrospection, GetterIntrospection, EventIntrospection, ContainerIntrospection, ExampleIntrospection } from './index.js';
import { isHelperCategory } from './categories.js';
import { DependencyCollector } from './dependencies.js';
import * as ts from 'typescript';
import * as fs from 'fs';
import * as path from 'path';
import { glob } from 'glob';
import { z } from 'zod'
import { FeatureStateSchema, FeatureOptionsSchema } from '../schemas/base.js'

export const IntrospectionScannerStateSchema = FeatureStateSchema.extend({
  scanResults: z.array(z.any()).default([]),
  containerResults: z.array(z.any()).default([]),
  lastScanTime: z.date().nullable().default(null),
  scannedFiles: z.array(z.string()).default([]),
})

export const IntrospectionScannerOptionsSchema = FeatureOptionsSchema.extend({
  src: z.array(z.string()).optional(),
  outputPath: z.string().optional(),
  includePrivate: z.boolean().optional(),
  importSource: z.string().optional(),
  dependencies: z.boolean().optional().describe('Record which helpers each helper reaches for through the container (default true)'),
})

export type IntrospectionScannerState = z.infer<typeof IntrospectionScannerStateSchema>
export type IntrospectionScannerOptions = z.infer<typeof IntrospectionScannerOptionsSchema>

export class IntrospectionScannerFeature extends Feature<IntrospectionScannerState, IntrospectionScannerOptions> {
  static override shortcut = 'introspectionScanner';
  static override stability = 'core' as const;
  static override category = 'system' as const;
  static override description = 'Scans TypeScript files for Helper classes and generates introspection data using AST analysis';
  static override stateSchema = IntrospectionScannerStateSchema;
  static override optionsSchema = IntrospectionScannerOptionsSchema;

  override get initialState(): IntrospectionScannerState {
    return {
      ...super.initialState,
      scanResults: [],
      containerResults: [],
      lastScanTime: null,
      scannedFiles: []
    };
  }

  override async enable(options: Partial<IntrospectionScannerOptions> = {}): Promise<this> {
    const fullOptions: IntrospectionScannerOptions = {
      src: [],
      outputPath: 'src/introspection/generated.ts',
      includePrivate: false,
      ...options
    };
    
    await super.enable(fullOptions);
    
    if (!this.options.src || this.options.src.length === 0) {
      throw new Error('IntrospectionScanner requires src directories to be specified');
    }

    return this;
  }

  /**
   * Scan the specified source directories for Helper classes and extract introspection data
   */
  async scan(): Promise<HelperIntrospection[]> {
    const startTime = Date.now();
    this.emit('scanStarted', { directories: this.options.src });

    try {
      const results: HelperIntrospection[] = [];
      const containerResults: Partial<ContainerIntrospection>[] = [];
      const scannedFiles: string[] = [];
      this.dependencyCollector = new DependencyCollector(process.cwd());
      this.rawLookups = new Map();

      for (const srcDir of this.options.src || []) {
        const files = await this.findTypeScriptFiles(srcDir);
        scannedFiles.push(...files);

        for (const file of files) {
          const { helpers, containers } = await this.analyzeFile(file);
          results.push(...helpers);
          containerResults.push(...containers);
        }
      }

      if (this.options.dependencies !== false) this.resolveDependencies(results);

      this.setState({
        scanResults: results,
        containerResults,
        lastScanTime: new Date(),
        scannedFiles
      });

      const duration = Date.now() - startTime;
      this.emit('scanCompleted', {
        results: results.length,
        containers: containerResults.length,
        files: scannedFiles.length,
        duration
      });

      return results;
    } catch (error) {
      this.emit('scanFailed', error);
      throw error;
    }
  }

  /**
   * Generate a TypeScript file that populates the introspection registry
   */
  async generateRegistryScript(): Promise<string> {
    let results = this.state.get('scanResults');
    if (!results || results.length === 0) {
      await this.scan();
      results = this.state.get('scanResults');
    }

    const containerResults = this.state.get('containerResults') || [];
    const script = this.createRegistryScript(results!, containerResults);

    if (this.options.outputPath) {
      await fs.promises.writeFile(this.options.outputPath, script);
      this.emit('scriptGenerated', { path: this.options.outputPath });
    }

    return script;
  }

  private dependencyCollector: DependencyCollector | null = null;
  private rawLookups = new Map<HelperIntrospection, ReturnType<DependencyCollector['collect']>>();

  /**
   * Turns the raw container lookups found during the scan into `uses` lists.
   * Runs after every file is scanned, so feature names defined anywhere in
   * this scan count, along with every feature the running container knows.
   */
  private resolveDependencies(results: HelperIntrospection[]) {
    const featureNames = new Set<string>()
    for (const name of (this.container as any).features?.available || []) featureNames.add(String(name).split('.').pop()!)
    for (const result of results) {
      if (result.id.startsWith('features.')) featureNames.add(result.id.slice('features.'.length))
    }

    for (const result of results) {
      const lookups = this.rawLookups.get(result)
      if (!lookups) continue
      const uses = DependencyCollector.resolveLookups(lookups, result.id, featureNames)
      if (uses.length > 0) result.uses = uses
    }
  }

  private async findTypeScriptFiles(srcPath: string): Promise<string[]> {
    // If it's a direct .ts file path, return it directly (if it exists)
    if (srcPath.endsWith('.ts')) {
      try {
        await fs.promises.access(srcPath);
        return [srcPath];
      } catch {
        return [];
      }
    }

    const pattern = path.join(srcPath, '**/*.ts');
    const files = await glob(pattern, {
      ignore: ['**/*.d.ts', '**/node_modules/**']
    });
    return files.sort();
  }

  private async analyzeFile(filePath: string): Promise<{ helpers: HelperIntrospection[], containers: Partial<ContainerIntrospection>[] }> {
    const sourceCode = await fs.promises.readFile(filePath, 'utf-8');
    const sourceFile = ts.createSourceFile(
      filePath,
      sourceCode,
      ts.ScriptTarget.Latest,
      true
    );

    const helpers: HelperIntrospection[] = [];
    const containers: Partial<ContainerIntrospection>[] = [];

    const visit = (node: ts.Node) => {
      if (ts.isClassDeclaration(node)) {
        if (this.extendsContainer(node)) {
          const containerData = this.analyzeContainerClass(node, sourceFile);
          if (containerData) {
            containers.push(containerData);
          }
        } else {
          const introspection = this.analyzeClass(node, sourceFile);
          if (introspection) {
            helpers.push(introspection);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return { helpers, containers };
  }

  private analyzeClass(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): HelperIntrospection | null {
    const className = classNode.name?.text;
    if (!className) return null;

    // Check if this extends Helper, Feature, Client, or Server
    const isHelperClass = this.extendsHelper(classNode);
    if (!isHelperClass) return null;

    const shortcut = this.extractShortcut(classNode);
    if (!shortcut) return null;

    const description = this.extractJSDocDescription(classNode);
    const stability = this.extractStability(classNode);
    const category = this.extractCategory(classNode);
    const methods = this.extractMethods(classNode, sourceFile);
    const getters = this.extractGetters(classNode, sourceFile);
    const events = this.extractEvents(classNode, sourceFile);
    const examples = this.extractJSDocExamples(classNode);
    const types = this.collectReferencedTypes(methods, getters, sourceFile);

    // state and options are derived at runtime from Zod schemas
    // via interceptRegistration — no need to extract them at build time
    const result: HelperIntrospection = {
      id: shortcut,
      description: description || `${className} helper`,
      shortcut,
      className,
      methods,
      getters,
      events,
      state: {},
      options: {},
      envVars: [],
      ...(stability ? { stability } : {}),
      ...(category ? { category } : {}),
      ...(examples.length > 0 ? { examples } : {}),
      ...(Object.keys(types).length > 0 ? { types } : {}),
    };

    if (this.options.dependencies !== false && this.dependencyCollector) {
      this.rawLookups.set(result, this.dependencyCollector.collect(classNode, sourceFile));
    }

    return result;
  }

  private extendsHelper(classNode: ts.ClassDeclaration): boolean {
    if (!classNode.heritageClauses) return false;

    for (const clause of classNode.heritageClauses) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
        for (const type of clause.types) {
          if (type.expression) {
            const typeName = type.expression.getText();
            if (['Helper', 'Feature', 'Client', 'Server'].some(base => typeName.includes(base))) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  /**
   * Container-specific getters to exclude from introspection.
   * These are framework internals (class references, utility objects) not useful in inspection.
   */
  private static CONTAINER_SKIP_GETTERS = new Set([
    'Feature', 'Helper', 'State', 'z',
  ]);

  private extendsContainer(classNode: ts.ClassDeclaration): boolean {
    const className = classNode.name?.text;
    const containerNames = ['Container', 'NodeContainer', 'WebContainer', 'AGIContainer'];

    // The root Container class itself is a container
    if (className && containerNames.includes(className)) return true;

    if (!classNode.heritageClauses) return false;

    for (const clause of classNode.heritageClauses) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
        for (const type of clause.types) {
          if (type.expression) {
            const typeName = type.expression.getText();
            if (containerNames.some(base => typeName.includes(base))) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  /**
   * Analyze a Container class and extract introspection data.
   * Container classes don't have a shortcut; they use className as the key.
   */
  private analyzeContainerClass(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): Partial<ContainerIntrospection> | null {
    const className = classNode.name?.text;
    if (!className) return null;

    const description = this.extractJSDocDescription(classNode);
    const methods = this.extractContainerMethods(classNode, sourceFile);
    const getters = this.extractContainerGetters(classNode, sourceFile);
    const events = this.extractEvents(classNode, sourceFile);

    return {
      className,
      description: description || `${className} container`,
      methods,
      getters,
      events,
    };
  }


  private extractContainerMethods(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): Record<string, MethodIntrospection> {
    const methods: Record<string, MethodIntrospection> = {};

    for (const member of classNode.members) {
      if (ts.isMethodDeclaration(member) && member.name) {
        const methodName = member.name.getText();

        // Skip private methods unless includePrivate is true
        const isPrivate = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword);
        if (isPrivate && !this.options.includePrivate) continue;

        // Skip static methods
        const isStatic = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) continue;

        // Skip methods starting with _ (internal methods like _hide)
        if (methodName.startsWith('_')) continue;

        // Skip methods tagged with @internal
        if (this.hasJSDocTag(member, 'internal')) continue;

        const description = this.extractJSDocDescription(member) || '';
        const parameters = this.extractParameters(member);
        const required = this.extractRequiredParameters(member);
        const returns = this.extractReturnType(member);
        const examples = this.extractJSDocExamples(member);

        methods[methodName] = {
          description,
          parameters,
          required,
          returns,
          ...(examples.length > 0 ? { examples } : {}),
        };
        continue;
      }

      // Function-valued properties on containers are callable members too
      const fnProp = this.extractFunctionValuedProperty(member);
      if (fnProp) {
        methods[fnProp.name] = fnProp.introspection;
      }
    }

    return methods;
  }

  private extractContainerGetters(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): Record<string, GetterIntrospection> {
    const getters: Record<string, GetterIntrospection> = {};

    for (const member of classNode.members) {
      if (ts.isGetAccessorDeclaration(member) && member.name) {
        const getterName = member.name.getText();

        // Skip container framework getters
        if (IntrospectionScannerFeature.CONTAINER_SKIP_GETTERS.has(getterName)) continue;

        // Skip getters tagged with @internal
        if (this.hasJSDocTag(member, 'internal')) continue;

        // Skip private getters unless includePrivate is true
        const isPrivate = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword);
        if (isPrivate && !this.options.includePrivate) continue;

        // Skip static getters
        const isStatic = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) continue;

        const description = this.extractJSDocDescriptionFromAccessor(member) || '';
        const returns = this.resolveReturnType(member, member.type, 'any');
        const examples = this.extractJSDocExamples(member);

        getters[getterName] = {
          description,
          returns,
          ...(examples.length > 0 ? { examples } : {}),
        };
      }
    }

    return getters;
  }

  private extractShortcut(classNode: ts.ClassDeclaration): string | null {
    // Look for static shortcut property
    for (const member of classNode.members) {
      if (ts.isPropertyDeclaration(member) && 
          member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword) &&
          member.name?.getText() === 'shortcut') {
        
        if (member.initializer) {
          if (ts.isStringLiteral(member.initializer)) {
            return member.initializer.text;
          } else if (ts.isAsExpression(member.initializer) && ts.isStringLiteral(member.initializer.expression)) {
            return member.initializer.expression.text;
          } else {
            // For cases like "features.fs" as const, extract the string part
            const text = member.initializer.getText();
            const match = text.match(/^"([^"]+)"/);
            if (match && match[1]) {
              return match[1];
            }
          }
        }
      }
    }
    return null;
  }

  private extractStability(classNode: ts.ClassDeclaration): 'core' | 'stable' | 'experimental' | null {
    const value = this.extractStaticStringLiteral(classNode, 'stability');
    if (value === 'core' || value === 'stable' || value === 'experimental') {
      return value;
    }
    return null;
  }

  private extractCategory(classNode: ts.ClassDeclaration): string | null {
    const value = this.extractStaticStringLiteral(classNode, 'category');
    return value && isHelperCategory(value) ? value : null;
  }

  /** Extract the string value of a `static <propName> = '...'` declaration (handles `as const`). */
  private extractStaticStringLiteral(classNode: ts.ClassDeclaration, propName: string): string | null {
    for (const member of classNode.members) {
      if (ts.isPropertyDeclaration(member) &&
          member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword) &&
          member.name?.getText() === propName) {

        if (member.initializer) {
          if (ts.isStringLiteral(member.initializer)) {
            return member.initializer.text;
          } else if (ts.isAsExpression(member.initializer) && ts.isStringLiteral(member.initializer.expression)) {
            return member.initializer.expression.text;
          } else {
            const match = member.initializer.getText().match(/^['"]([^'"]+)['"]/);
            if (match && match[1]) return match[1];
          }
        }
      }
    }
    return null;
  }

  private extractJSDocDescription(node: ts.ClassDeclaration | ts.MethodDeclaration): string | null {
    // Use TypeScript's built-in function to get leading comments
    const sourceFile = node.getSourceFile();
    const fullText = sourceFile.getFullText();
    
    // Get the text range for the node including leading trivia (comments)
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());
    
    if (ranges && ranges.length > 0) {
      // Find the last JSDoc comment (the one immediately before the node)
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (!range) continue;
        const commentText = fullText.substring(range.pos, range.end);
        
        // Check if it's a JSDoc comment (starts with /**)
        if (commentText.startsWith('/**')) {
          // Extract the content between /** and */
          const content = commentText.slice(3, -2);
          
          // Clean up by removing * prefixes and extracting main description
          const lines = content.split('\n');
          const cleanLines: string[] = [];
          
          for (const line of lines) {
            const cleaned = line.replace(/^\s*\*\s?/, '').trim();
            if (cleaned && !cleaned.startsWith('@')) {
              cleanLines.push(cleaned);
            } else if (cleaned.startsWith('@')) {
              // Stop at first @tag
              break;
            }
          }
          
          const description = cleanLines.join(' ').trim();
          return description || null;
        }
      }
    }
    
    return null;
  }

  private extractJSDocParamDescriptions(method: ts.Node): {
    params: Record<string, string>,
    subProps: Record<string, Record<string, string>>
  } {
    const params: Record<string, string> = {};
    const subProps: Record<string, Record<string, string>> = {};

    const sourceFile = method.getSourceFile();
    const fullText = sourceFile.getFullText();

    const ranges = ts.getLeadingCommentRanges(fullText, method.getFullStart());

    if (ranges && ranges.length > 0) {
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (range) {
          const commentText = fullText.substring(range.pos, range.end);

          if (commentText.startsWith('/**')) {
            const content = commentText.slice(3, -2);

            const lines = content.split('\n');
            for (const line of lines) {
              const cleaned = line.replace(/^\s*\*\s?/, '').trim();

              // Match @param {type} name.subProp or @param {type} [name.subProp=default] - description
              const paramMatch = cleaned.match(/^@param\s+(?:\{[^}]*\}\s+)?\[?([\w.]+)(?:=[^\]]*)?\]?\s*-?\s*(.+)$/);
              if (paramMatch && paramMatch[1] && paramMatch[2]) {
                const fullName = paramMatch[1];
                const description = paramMatch[2].trim();

                if (fullName.includes('.')) {
                  // Sub-property: e.g. options.cached -> { options: { cached: "..." } }
                  const parts = fullName.split('.');
                  const parentName = parts[0]!;
                  const propName = parts.slice(1).join('.');
                  if (!subProps[parentName]) subProps[parentName] = {};
                  subProps[parentName]![propName] = description;
                } else {
                  params[fullName] = description;
                }
              }
            }
            break;
          }
        }
      }
    }

    return { params, subProps };
  }

  private extractMethods(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): Record<string, MethodIntrospection> {
    const methods: Record<string, MethodIntrospection> = {};

    for (const member of classNode.members) {
      if (ts.isMethodDeclaration(member) && member.name) {
        const methodName = member.name.getText();

        // Skip private methods unless includePrivate is true
        const isPrivate = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword);
        if (isPrivate && !this.options.includePrivate) continue;

        // Skip static methods (like attach)
        const isStatic = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) continue;

        // Skip methods tagged with @internal
        if (this.hasJSDocTag(member, 'internal')) continue;

        const description = this.extractJSDocDescription(member) || '';
        const parameters = this.extractParameters(member);
        const required = this.extractRequiredParameters(member);
        const returns = this.extractReturnType(member);
        const examples = this.extractJSDocExamples(member);

        methods[methodName] = {
          description,
          parameters,
          required,
          returns,
          ...(examples.length > 0 ? { examples } : {}),
        };
        continue;
      }

      // Function-valued property declarations (e.g. `print = (...args) => {...}` or
      // `print = Object.assign((...args) => {...}, { red: ... })`) are callable
      // members too — surface them as methods so introspection doesn't hide them.
      const fnProp = this.extractFunctionValuedProperty(member);
      if (fnProp) {
        methods[fnProp.name] = fnProp.introspection;
      }
    }

    return methods;
  }

  /**
   * Detect a class property whose value is a function — either a direct
   * arrow/function expression, or an `Object.assign(fn, {...})` call that
   * attaches extra members to a function (like `ui.print`). Returns a
   * MethodIntrospection for it, or null when the member is not a public
   * function-valued property.
   */
  private extractFunctionValuedProperty(member: ts.ClassElement): { name: string; introspection: MethodIntrospection } | null {
    if (!ts.isPropertyDeclaration(member) || !member.name) return null;

    const propName = member.name.getText();

    // Skip internal/private/static properties, same rules as methods
    if (propName.startsWith('_')) return null;
    const isPrivate = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword);
    if (isPrivate && !this.options.includePrivate) return null;
    const isStatic = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword);
    if (isStatic) return null;
    if (this.hasJSDocTag(member, 'internal')) return null;

    const fn = this.unwrapFunctionInitializer(member.initializer);
    if (!fn) return null;

    const description = this.extractJSDocFromNode(member, member.getSourceFile()) || '';
    // The JSDoc block (and its @param tags) sits on the property, not on the function expression
    const parameters = this.extractParameters(fn, member);
    const paramNames = this.parameterNames(fn.parameters);
    const required: string[] = [];

    fn.parameters.forEach((param, index) => {
      if (!param.questionToken && !param.initializer && !param.dotDotDotToken) {
        required.push(paramNames[index]!);
      }
    });

    const returns = fn.type ? fn.type.getText() : (member.type ? member.type.getText() : 'any');
    const examples = this.extractJSDocExamples(member);

    return {
      name: propName,
      introspection: {
        description,
        parameters,
        required,
        returns,
        ...(examples.length > 0 ? { examples } : {}),
      },
    };
  }

  /**
   * Unwrap a property initializer down to the function expression it carries,
   * looking through `as` casts, parentheses, and `Object.assign(fn, ...)` calls.
   */
  private unwrapFunctionInitializer(initializer: ts.Expression | undefined): ts.ArrowFunction | ts.FunctionExpression | null {
    if (!initializer) return null;

    let expr: ts.Expression = initializer;
    while (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr)) {
      expr = expr.expression;
    }

    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr;

    // Object.assign(fn, { ...attached members }) — a function with properties
    if (ts.isCallExpression(expr) && expr.expression.getText() === 'Object.assign' && expr.arguments.length > 0) {
      let first: ts.Expression = expr.arguments[0]!;
      while (ts.isAsExpression(first) || ts.isParenthesizedExpression(first)) {
        first = first.expression;
      }
      if (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) return first;
    }

    return null;
  }

  /**
   * Base class getters that should be excluded from introspection output.
   * These are inherited from Helper/Feature and not specific to individual features.
   */
  private static BASE_GETTERS = new Set([
    'initialState', 'container', 'options', 'context', 'cacheKey', 'isEnabled', 'shortcut'
  ]);

  /**
   * Base class events that should be excluded from introspection output.
   * These are inherited from Helper lifecycle and not specific to individual helpers.
   */
  private static BASE_EVENTS = new Set([
    'stateChange', 'enabled'
  ]);

  private extractGetters(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): Record<string, GetterIntrospection> {
    const getters: Record<string, GetterIntrospection> = {};

    for (const member of classNode.members) {
      if (ts.isGetAccessorDeclaration(member) && member.name) {
        const getterName = member.name.getText();

        // Skip base class getters
        if (IntrospectionScannerFeature.BASE_GETTERS.has(getterName)) continue;

        // Skip private getters unless includePrivate is true
        const isPrivate = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.PrivateKeyword);
        if (isPrivate && !this.options.includePrivate) continue;

        // Skip static getters
        const isStatic = member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.StaticKeyword);
        if (isStatic) continue;

        // Skip getters tagged with @internal
        if (this.hasJSDocTag(member, 'internal')) continue;

        const description = this.extractJSDocDescriptionFromAccessor(member) || '';
        const returns = this.resolveReturnType(member, member.type, 'any');
        const examples = this.extractJSDocExamples(member);

        getters[getterName] = {
          description,
          returns,
          ...(examples.length > 0 ? { examples } : {}),
        };
      }
    }

    return getters;
  }

  /**
   * Extract a return type from a node, preferring explicit TS annotation,
   * falling back to JSDoc @returns {Type}, then to the given default.
   */
  private resolveReturnType(node: ts.Node, typeNode: ts.TypeNode | undefined, fallback: string): string {
    if (typeNode) return typeNode.getText();

    const sourceFile = node.getSourceFile();
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());

    if (ranges && ranges.length > 0) {
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (!range) continue;
        const commentText = fullText.substring(range.pos, range.end);
        if (!commentText.startsWith('/**')) continue;

        const match = commentText.match(/@returns?\s*\{([^}]+)\}/);
        if (match && match[1]) return match[1].trim();
      }
    }

    return fallback;
  }

  /**
   * Check if a node's JSDoc comment contains a specific @tag (e.g. @internal).
   */
  private hasJSDocTag(node: ts.Node, tagName: string): boolean {
    const sourceFile = node.getSourceFile();
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());

    if (!ranges || ranges.length === 0) return false;

    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i];
      if (!range) continue;
      const commentText = fullText.substring(range.pos, range.end);
      if (!commentText.startsWith('/**')) continue;

      // Check for @tagName anywhere in the JSDoc
      if (new RegExp(`@${tagName}\\b`).test(commentText)) {
        return true;
      }
    }

    return false;
  }

  private extractJSDocDescriptionFromAccessor(node: ts.GetAccessorDeclaration): string | null {
    const sourceFile = node.getSourceFile();
    const fullText = sourceFile.getFullText();

    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());

    if (ranges && ranges.length > 0) {
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (!range) continue;
        const commentText = fullText.substring(range.pos, range.end);

        if (commentText.startsWith('/**')) {
          const content = commentText.slice(3, -2);
          const lines = content.split('\n');
          const cleanLines: string[] = [];

          for (const line of lines) {
            const cleaned = line.replace(/^\s*\*\s?/, '').trim();
            if (cleaned && !cleaned.startsWith('@')) {
              cleanLines.push(cleaned);
            } else if (cleaned.startsWith('@')) {
              break;
            }
          }

          const description = cleanLines.join(' ').trim();
          return description || null;
        }
      }
    }

    return null;
  }

  /**
   * Extract @example blocks from JSDoc comments on any node type.
   * Supports fenced code blocks (```lang ... ```) within @example tags.
   * Returns an empty array if no examples are found.
   */
  private extractJSDocExamples(node: ts.Node): ExampleIntrospection[] {
    const sourceFile = node.getSourceFile();
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());

    if (!ranges || ranges.length === 0) return [];

    for (let i = ranges.length - 1; i >= 0; i--) {
      const range = ranges[i];
      if (!range) continue;
      const commentText = fullText.substring(range.pos, range.end);
      if (!commentText.startsWith('/**')) continue;

      const content = commentText.slice(3, -2);
      const lines = content.split('\n');
      const examples: ExampleIntrospection[] = [];

      let inExample = false;
      let inFence = false;
      let language = 'ts';
      let codeLines: string[] = [];

      for (const line of lines) {
        const cleaned = line.replace(/^\s*\*\s?/, '');

        if (cleaned.trim().startsWith('@example')) {
          // If we were already collecting an example, save it
          if (inExample && codeLines.length > 0) {
            examples.push({ language, code: codeLines.join('\n').trim() });
          }
          inExample = true;
          inFence = false;
          language = 'ts';
          codeLines = [];
          continue;
        }

        if (!inExample) continue;

        // Another @tag ends the current example
        if (cleaned.trim().startsWith('@') && !cleaned.trim().startsWith('@example')) {
          if (codeLines.length > 0) {
            examples.push({ language, code: codeLines.join('\n').trim() });
          }
          inExample = false;
          inFence = false;
          codeLines = [];
          continue;
        }

        const trimmed = cleaned.trim();

        if (!inFence && trimmed.startsWith('```')) {
          inFence = true;
          const lang = trimmed.slice(3).trim();
          if (lang) language = lang === 'typescript' ? 'ts' : lang === 'javascript' ? 'js' : lang;
          continue;
        }

        if (inFence && trimmed === '```') {
          inFence = false;
          // Don't end the example yet — there could be more fences or text
          continue;
        }

        if (inFence) {
          codeLines.push(cleaned.replace(/^\s?/, ''));
        } else if (inExample && trimmed) {
          // Unfenced example code line
          codeLines.push(cleaned.replace(/^\s?/, ''));
        }
      }

      // Flush final example
      if (inExample && codeLines.length > 0) {
        examples.push({ language, code: codeLines.join('\n').trim() });
      }

      return examples;
    }

    return [];
  }

  private static PRIMITIVE_TYPES = new Set([
    'string', 'number', 'boolean', 'any', 'void', 'undefined', 'null',
    'never', 'unknown', 'object', 'bigint', 'symbol',
  ]);

  /**
   * Names for a parameter list. A destructured parameter (`{ query, limit }: SearchOpts`)
   * has no name of its own, and its source text can never match a JSDoc `@param` tag,
   * so it is named `options` (or `options<position>`, 1-based, when `options` is taken).
   */
  private parameterNames(params: ts.NodeArray<ts.ParameterDeclaration>): string[] {
    const named = params.filter(param => ts.isIdentifier(param.name)).map(param => param.name.getText());

    return params.map((param, index) => {
      if (ts.isIdentifier(param.name)) return param.name.getText();
      const name = named.includes('options') ? `options${index + 1}` : 'options';
      named.push(name);
      return name;
    });
  }

  private extractParameters(method: ts.SignatureDeclaration, docNode: ts.Node = method): Record<string, { type: string, description: string, properties?: Record<string, { type: string, description: string }> }> {
    const parameters: Record<string, { type: string, description: string, properties?: Record<string, { type: string, description: string }> }> = {};

    // Extract JSDoc parameter descriptions (including sub-property descriptions)
    const { params: paramDescriptions, subProps } = this.extractJSDocParamDescriptions(docNode);
    const sourceFile = method.getSourceFile();
    const paramNames = this.parameterNames(method.parameters);

    for (const [index, param] of method.parameters.entries()) {
      const paramName = paramNames[index]!;
      const type = param.type ? param.type.getText() : 'any';

      // A destructured parameter named `options` may also be documented as `@param opts`
      const docName = paramName === 'options' && !ts.isIdentifier(param.name) && !(paramName in paramDescriptions) && !subProps[paramName] ? 'opts' : paramName;

      // Use JSDoc description if available, otherwise fallback to generic description
      const description = paramDescriptions[docName] || `Parameter ${paramName}`;

      const entry: { type: string, description: string, properties?: Record<string, { type: string, description: string }> } = { type, description };

      // Resolve non-primitive types to their member properties
      const baseType = type.replace(/\[\]$/, '').replace(/\s*\|.*$/, '').trim();
      if (!IntrospectionScannerFeature.PRIMITIVE_TYPES.has(baseType)) {
        const properties = this.resolveTypeProperties(baseType, sourceFile);
        if (properties) {
          entry.properties = properties;
        }
      }

      // Merge JSDoc sub-property descriptions (e.g. @param {boolean} [options.cached] - ...)
      // into the resolved type properties
      const jsdocSubProps = subProps[docName];
      if (jsdocSubProps) {
        if (!entry.properties) entry.properties = {};
        for (const [propName, propDesc] of Object.entries(jsdocSubProps)) {
          if (entry.properties[propName]) {
            // Enrich existing property with JSDoc description if it was empty
            if (!entry.properties[propName].description) {
              entry.properties[propName].description = propDesc;
            }
          } else {
            entry.properties[propName] = { type: 'any', description: propDesc };
          }
        }
      }

      parameters[paramName] = entry;
    }

    return parameters;
  }

  /**
   * Resolves a type name to its member properties by searching the source file
   * for type alias or interface declarations.
   */
  private resolveTypeProperties(typeName: string, sourceFile: ts.SourceFile): Record<string, { type: string, description: string }> | null {
    for (const statement of sourceFile.statements) {
      // Handle: type Foo = { ... }
      if (ts.isTypeAliasDeclaration(statement) && statement.name.text === typeName) {
        if (ts.isTypeLiteralNode(statement.type)) {
          return this.extractTypeLiteralMembers(statement.type, sourceFile);
        }
      }
      // Handle: interface Foo { ... }
      if (ts.isInterfaceDeclaration(statement) && statement.name.text === typeName) {
        return this.extractInterfaceMembers(statement, sourceFile);
      }
    }
    return null;
  }

  private extractTypeLiteralMembers(node: ts.TypeLiteralNode, sourceFile: ts.SourceFile): Record<string, { type: string, description: string }> {
    const members: Record<string, { type: string, description: string }> = {};

    for (const member of node.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = member.name.getText();
        const type = member.type ? member.type.getText() : 'any';
        const description = this.extractJSDocFromNode(member, sourceFile) || '';
        members[name] = { type, description };
      }
    }

    return Object.keys(members).length > 0 ? members : null as any;
  }

  private extractInterfaceMembers(node: ts.InterfaceDeclaration, sourceFile: ts.SourceFile): Record<string, { type: string, description: string }> {
    const members: Record<string, { type: string, description: string }> = {};

    for (const member of node.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = member.name.getText();
        const type = member.type ? member.type.getText() : 'any';
        const description = this.extractJSDocFromNode(member, sourceFile) || '';
        members[name] = { type, description };
      }
    }

    return Object.keys(members).length > 0 ? members : null as any;
  }

  /**
   * Collect all non-primitive type names referenced in method parameters and return types,
   * then resolve each to its properties from the source file. Returns a map of type name
   * to its property definitions, suitable for emitting as standalone interface declarations.
   */
  private collectReferencedTypes(
    methods: Record<string, MethodIntrospection>,
    getters: Record<string, { returns: string; description: string }>,
    sourceFile: ts.SourceFile
  ): Record<string, { description: string; properties: Record<string, { type: string; description: string; optional?: boolean }> }> {
    const types: Record<string, { description: string; properties: Record<string, { type: string; description: string; optional?: boolean }> }> = {};
    const seen = new Set<string>();

    const tryResolve = (rawType: string) => {
      // Extract type names from complex type strings
      // e.g. "Promise<GrepMatch[]>" -> "GrepMatch"
      // e.g. "GrepOptions" -> "GrepOptions"
      // e.g. "string | Foo" -> "Foo"
      // e.g. "Omit<GrepOptions, 'pattern'>" -> "GrepOptions"
      const typeNames = this.extractTypeNames(rawType);

      for (const typeName of typeNames) {
        if (seen.has(typeName)) continue;
        seen.add(typeName);

        if (IntrospectionScannerFeature.PRIMITIVE_TYPES.has(typeName)) continue;

        const properties = this.resolveTypePropertiesWithOptional(typeName, sourceFile);
        if (properties && Object.keys(properties).length > 0) {
          // Extract JSDoc description from the type declaration itself
          const description = this.extractTypeDescription(typeName, sourceFile) || '';
          types[typeName] = { description, properties };

          // Recursively resolve types referenced in properties
          for (const prop of Object.values(properties)) {
            tryResolve(prop.type);
          }
        }
      }
    };

    // Collect from method parameters and return types
    for (const method of Object.values(methods)) {
      for (const param of Object.values(method.parameters || {})) {
        tryResolve(param.type);
      }
      if (method.returns) {
        tryResolve(method.returns);
      }
    }

    // Collect from getter return types
    for (const getter of Object.values(getters)) {
      if (getter.returns) {
        tryResolve(getter.returns);
      }
    }

    return types;
  }

  /**
   * Extract concrete type names from a potentially complex type string.
   * Handles generics, unions, intersections, arrays, and utility types.
   */
  private extractTypeNames(typeStr: string): string[] {
    if (!typeStr) return [];

    // Remove Promise<...> wrapper but keep the inner type
    // Remove array suffix [], Partial<>, Omit<>, Pick<>, etc.
    // Split on | and & for unions/intersections
    const names: string[] = [];

    // Match identifiers that look like type names (PascalCase or known patterns)
    // This regex finds all capitalized identifiers that aren't JS built-ins
    const matches = typeStr.match(/\b([A-Z][A-Za-z0-9_]*)\b/g) || [];
    const BUILTIN_TYPES = new Set([
      'Promise', 'Array', 'Record', 'Map', 'Set', 'WeakMap', 'WeakSet',
      'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract',
      'Buffer', 'Date', 'RegExp', 'Error', 'Function', 'Symbol',
      'AsyncIterable', 'Iterable', 'Iterator', 'AsyncIterator',
      'InstanceType', 'ReturnType', 'Parameters',
      'HTMLElement', 'Event', 'EventTarget',
      'Stats', // Node.js fs.Stats — commonly used but not resolvable in-file
    ]);

    for (const match of matches) {
      if (!BUILTIN_TYPES.has(match) && !IntrospectionScannerFeature.PRIMITIVE_TYPES.has(match.toLowerCase())) {
        names.push(match);
      }
    }

    return [...new Set(names)];
  }

  /**
   * Like resolveTypeProperties but also captures whether each property is optional (has ?).
   */
  private resolveTypePropertiesWithOptional(typeName: string, sourceFile: ts.SourceFile): Record<string, { type: string; description: string; optional?: boolean }> | null {
    for (const statement of sourceFile.statements) {
      if (ts.isTypeAliasDeclaration(statement) && statement.name.text === typeName) {
        if (ts.isTypeLiteralNode(statement.type)) {
          return this.extractTypeLiteralMembersWithOptional(statement.type, sourceFile);
        }
      }
      if (ts.isInterfaceDeclaration(statement) && statement.name.text === typeName) {
        return this.extractInterfaceMembersWithOptional(statement, sourceFile);
      }
    }
    return null;
  }

  private extractTypeLiteralMembersWithOptional(node: ts.TypeLiteralNode, sourceFile: ts.SourceFile): Record<string, { type: string; description: string; optional?: boolean }> | null {
    const members: Record<string, { type: string; description: string; optional?: boolean }> = {};
    for (const member of node.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = member.name.getText();
        const type = member.type ? member.type.getText() : 'any';
        const description = this.extractJSDocFromNode(member, sourceFile) || '';
        const optional = !!member.questionToken;
        members[name] = { type, description, ...(optional ? { optional } : {}) };
      }
    }
    return Object.keys(members).length > 0 ? members : null;
  }

  private extractInterfaceMembersWithOptional(node: ts.InterfaceDeclaration, sourceFile: ts.SourceFile): Record<string, { type: string; description: string; optional?: boolean }> | null {
    const members: Record<string, { type: string; description: string; optional?: boolean }> = {};
    for (const member of node.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = member.name.getText();
        const type = member.type ? member.type.getText() : 'any';
        const description = this.extractJSDocFromNode(member, sourceFile) || '';
        const optional = !!member.questionToken;
        members[name] = { type, description, ...(optional ? { optional } : {}) };
      }
    }
    return Object.keys(members).length > 0 ? members : null;
  }

  /**
   * Extract the JSDoc description from a type alias or interface declaration.
   */
  private extractTypeDescription(typeName: string, sourceFile: ts.SourceFile): string | null {
    for (const statement of sourceFile.statements) {
      if (
        (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) &&
        statement.name.text === typeName
      ) {
        return this.extractJSDocFromNode(statement, sourceFile);
      }
    }
    return null;
  }

  /**
   * Extracts a JSDoc description from any node that may have leading comments.
   */
  private extractJSDocFromNode(node: ts.Node, sourceFile: ts.SourceFile): string | null {
    const fullText = sourceFile.getFullText();
    const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());

    if (ranges && ranges.length > 0) {
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        if (!range) continue;
        const commentText = fullText.substring(range.pos, range.end);

        if (commentText.startsWith('/**')) {
          const content = commentText.slice(3, -2);
          const lines = content.split('\n');
          const cleanLines: string[] = [];

          for (const line of lines) {
            const cleaned = line.replace(/^\s*\*\s?/, '').trim();
            if (cleaned && !cleaned.startsWith('@')) {
              cleanLines.push(cleaned);
            } else if (cleaned.startsWith('@')) {
              break;
            }
          }

          return cleanLines.join(' ').trim() || null;
        }

        // Handle single-line // comments
        if (commentText.startsWith('//')) {
          return commentText.replace(/^\/\/\s*/, '').trim() || null;
        }
      }
    }

    return null;
  }

  private extractRequiredParameters(method: ts.MethodDeclaration): string[] {
    const paramNames = this.parameterNames(method.parameters);
    return paramNames.filter((_, index) => {
      const param = method.parameters[index]!;
      return !param.questionToken && !param.initializer;
    });
  }

  private extractReturnType(method: ts.MethodDeclaration): string {
    return this.resolveReturnType(method, method.type, 'void');
  }

  private extractEvents(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): Record<string, EventIntrospection> {
    const events: Record<string, EventIntrospection> = {};

    // Look for this.emit() calls in methods
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && 
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression &&
          node.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
          node.expression.name.text === 'emit') {
        
        if (node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0]!)) {
          const eventName = node.arguments[0]!.text;

          // Skip base class lifecycle events
          if (IntrospectionScannerFeature.BASE_EVENTS.has(eventName)) return;

          if (!events[eventName]) {
            events[eventName] = {
              name: eventName,
              description: `Event emitted by ${classNode.name?.text || 'class'}`,
              arguments: {}
            };
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    for (const member of classNode.members) {
      if (ts.isMethodDeclaration(member)) {
        visit(member);
      }
    }

    return events;
  }

  private createRegistryScript(results: HelperIntrospection[], containerResults: Partial<ContainerIntrospection>[] = []): string {
    const hasContainers = containerResults.length > 0;

    const importSource = this.options.importSource || './index.js';
    let imports = `import { setBuildTimeData`;
    if (hasContainers) {
      imports += `, setContainerBuildTimeData`;
    }
    imports += ` } from '${importSource}';\n\n`;

    // Sort by id/className for deterministic output across runs
    const sortedResults = [...results].sort((a, b) => a.id.localeCompare(b.id));
    const sortedContainers = [...containerResults].sort((a, b) => (a.className || '').localeCompare(b.className || ''));

    const registrations = sortedResults.map(result => {
      const data = JSON.stringify(result, null, 2);
      return `setBuildTimeData('${result.id}', ${data});`;
    }).join('\n\n');

    let containerRegistrations = '';
    if (hasContainers) {
      containerRegistrations = '\n\n// Container introspection data\n' + sortedContainers.map(result => {
        const data = JSON.stringify(result, null, 2);
        return `setContainerBuildTimeData('${result.className}', ${data});`;
      }).join('\n\n');
    }

    // Explicit annotations keep tsc from serializing the huge inferred literal types (TS7056)
    const exportStatement = `\nexport const introspectionData: Record<string, any>[] = ${JSON.stringify(sortedResults, null, 2)};\n`;
    const containerExport = hasContainers ? `\nexport const containerIntrospectionData: Record<string, any>[] = ${JSON.stringify(sortedContainers, null, 2)};\n` : '';

    return `${imports}// Auto-generated introspection registry data\n\n${registrations}${containerRegistrations}${exportStatement}${containerExport}`;
  }
}

// Register the feature
import { features } from '../feature.js';

declare module '../feature.js' {
  interface AvailableFeatures {
    introspectionScanner: typeof IntrospectionScannerFeature;
  }
}

export default features.register('introspectionScanner', IntrospectionScannerFeature);
