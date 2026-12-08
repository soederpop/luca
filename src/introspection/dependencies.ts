import * as ts from 'typescript'
import * as fs from 'fs'
import * as path from 'path'
import type { HelperDependency } from './index.js'

/**
 * Finds which other helpers a helper class reaches for through the container.
 *
 * The container lets any helper reach any other, which hides dependencies:
 * you can't tell what a helper needs by reading its signature. This module
 * recovers them statically, so `luca describe` can show them.
 *
 * It looks for two forms:
 * - factory calls: `container.feature('fs')`, `.client('openai')`, `.server('express')`
 * - attached shortcuts: `container.fs`, or `const { fs } = this.container`
 *
 * It follows the code the class can reach: top-level functions in the same
 * file, and values imported from relative paths, transitively. It does not
 * descend into other helper classes (they are their own node in the graph),
 * and it skips package imports.
 *
 * This file uses fs/path/typescript directly because it runs inside the
 * introspection scanner, at build time, before any container exists.
 */

/** A factory or shortcut lookup found in source, before shortcut names are resolved. */
type RawLookup =
  | { form: 'factory'; kind: 'feature' | 'client' | 'server'; name?: string; expression?: string; from?: string }
  | { form: 'shortcut'; name: string; from?: string }

type ModuleInfo = {
  file: string
  sourceFile: ts.SourceFile
  /** top-level declarations by local name */
  declarations: Map<string, ts.Node>
  /** local name -> { module specifier, imported name ('default' | '*' | name) } for value imports */
  imports: Map<string, { specifier: string; imported: string }>
}

const FACTORY_KINDS = new Set(['feature', 'client', 'server'])
const MAX_EXPRESSION_LENGTH = 80

function isContainerReceiver(node: ts.Expression): boolean {
  if (ts.isIdentifier(node)) return node.text === 'container'
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'container'
  return false
}

const BOUNDARY_NAME = /(^|\.)(Helper|Feature|Client|Server|Container)$|(Feature|Client|Server|Container)$/

/**
 * True for classes the walker must not descend into: helpers (each is its own
 * node in the graph), containers, and the framework base classes. Walking a
 * container class would pull in everything the container touches.
 */
export function isBoundaryClass(node: ts.ClassDeclaration): boolean {
  if (node.name && BOUNDARY_NAME.test(node.name.text)) return true
  for (const clause of node.heritageClauses || []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
    for (const type of clause.types) {
      if (BOUNDARY_NAME.test(type.expression.getText())) return true
    }
  }
  return false
}

export class DependencyCollector {
  private modules = new Map<string, ModuleInfo | null>()

  constructor(private readonly rootDir: string = process.cwd()) {}

  /**
   * Returns the raw lookups reachable from a helper class.
   * Call resolveLookups() afterwards, once every feature name is known.
   */
  collect(classNode: ts.ClassDeclaration, sourceFile: ts.SourceFile): RawLookup[] {
    const home = this.moduleFor(sourceFile.fileName, sourceFile)
    if (!home) return []

    const found: RawLookup[] = []
    const visited = new Set<ts.Node>([classNode])
    const queue: Array<{ node: ts.Node; module: ModuleInfo }> = [{ node: classNode, module: home }]

    while (queue.length) {
      const { node, module } = queue.shift()!
      const from = module === home ? undefined : this.relative(module.file)

      const enqueue = (target: { node: ts.Node; module: ModuleInfo } | null) => {
        if (!target || visited.has(target.node)) return
        if (ts.isClassDeclaration(target.node) && isBoundaryClass(target.node)) return
        visited.add(target.node)
        queue.push(target)
      }

      const walk = (n: ts.Node) => {
        // Types (annotations, `extends Feature`, `implements`) are not runtime lookups.
        if (ts.isTypeNode(n) || ts.isHeritageClause(n)) return

        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const method = n.expression.name.text
          if (FACTORY_KINDS.has(method) && isContainerReceiver(n.expression.expression)) {
            const arg = n.arguments[0] ? unwrapExpression(n.arguments[0]) : undefined
            const kind = method as 'feature' | 'client' | 'server'
            if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
              found.push({ form: 'factory', kind, name: arg.text, from })
            } else if (arg) {
              found.push({ form: 'factory', kind, expression: arg.getText(module.sourceFile).slice(0, MAX_EXPRESSION_LENGTH), from })
            }
          }
        }

        if (ts.isPropertyAccessExpression(n) && isContainerReceiver(n.expression)) {
          found.push({ form: 'shortcut', name: n.name.text, from })
        }

        if (ts.isVariableDeclaration(n) && n.initializer && ts.isObjectBindingPattern(n.name) && isContainerReceiver(n.initializer)) {
          for (const element of n.name.elements) {
            const key = element.propertyName ?? element.name
            if (ts.isIdentifier(key)) found.push({ form: 'shortcut', name: key.text, from })
          }
        }

        if (ts.isIdentifier(n) && !isDeclarationName(n)) {
          const name = n.text
          const local = module.declarations.get(name)
          if (local) enqueue({ node: local, module })

          const imported = module.imports.get(name)
          if (imported) {
            if (imported.imported === '*') {
              // namespace import: follow `ns.member` when we can see the member
              const parent = n.parent
              const target = this.resolveModule(module.file, imported.specifier)
              if (target && ts.isPropertyAccessExpression(parent) && parent.expression === n) {
                enqueue(this.findExport(target, parent.name.text, new Set()))
              }
            } else {
              const target = this.resolveModule(module.file, imported.specifier)
              if (target) enqueue(this.findExport(target, imported.imported, new Set()))
            }
          }
        }

        ts.forEachChild(n, walk)
      }

      walk(node)
    }

    return found
  }

  /**
   * Turns raw lookups into dependency records.
   *
   * @param lookups - output of collect()
   * @param selfId - the helper's own id, e.g. "features.fs", dropped from its own list
   * @param featureNames - every feature name that can be attached to the container,
   *   used to tell `container.fs` (a feature) from `container.paths` (a container member)
   */
  static resolveLookups(lookups: RawLookup[], selfId: string, featureNames: Set<string>): HelperDependency[] {
    const byKey = new Map<string, HelperDependency>()

    for (const lookup of lookups) {
      let dep: HelperDependency | null = null

      if (lookup.form === 'factory') {
        if (lookup.name) {
          dep = { id: `${lookup.kind}s.${lookup.name}`, kind: lookup.kind }
        } else {
          dep = { id: `${lookup.kind}s.*`, kind: lookup.kind, dynamic: true, expression: lookup.expression }
        }
      } else if (featureNames.has(lookup.name)) {
        dep = { id: `features.${lookup.name}`, kind: 'feature' }
      }

      if (!dep || dep.id === selfId) continue
      if (lookup.from) dep.from = lookup.from

      const key = dep.dynamic ? `${dep.id}:${dep.expression}` : dep.id
      const existing = byKey.get(key)
      // Prefer the record found in the helper's own file: it is the most direct evidence.
      if (!existing || (existing.from && !dep.from)) byKey.set(key, dep)
    }

    return [...byKey.values()].sort((a, b) => {
      if (!!a.dynamic !== !!b.dynamic) return a.dynamic ? 1 : -1
      return a.id.localeCompare(b.id)
    })
  }

  private relative(file: string): string {
    return path.relative(this.rootDir, file).split(path.sep).join('/')
  }

  private moduleFor(file: string, sourceFile?: ts.SourceFile): ModuleInfo | null {
    const key = path.resolve(file)
    if (this.modules.has(key)) return this.modules.get(key)!

    let sf = sourceFile
    if (!sf) {
      try {
        sf = ts.createSourceFile(key, fs.readFileSync(key, 'utf-8'), ts.ScriptTarget.Latest, true)
      } catch {
        this.modules.set(key, null)
        return null
      }
    }

    const info: ModuleInfo = { file: key, sourceFile: sf, declarations: new Map(), imports: new Map() }

    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) info.declarations.set(stmt.name.text, stmt)
      else if (ts.isClassDeclaration(stmt) && stmt.name) info.declarations.set(stmt.name.text, stmt)
      else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) info.declarations.set(decl.name.text, decl)
        }
      } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const clause = stmt.importClause
        if (!clause || clause.isTypeOnly) continue
        const specifier = stmt.moduleSpecifier.text
        if (!specifier.startsWith('.')) continue
        if (clause.name) info.imports.set(clause.name.text, { specifier, imported: 'default' })
        const bindings = clause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) {
          info.imports.set(bindings.name.text, { specifier, imported: '*' })
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue
            info.imports.set(el.name.text, { specifier, imported: (el.propertyName ?? el.name).text })
          }
        }
      }
    }

    this.modules.set(key, info)
    return info
  }

  private resolveModule(fromFile: string, specifier: string): ModuleInfo | null {
    const base = path.resolve(path.dirname(fromFile), specifier)
    const stripped = base.replace(/\.(m?js|jsx)$/, '')
    const candidates = [base, `${stripped}.ts`, `${stripped}.tsx`, path.join(stripped, 'index.ts')]
    for (const candidate of candidates) {
      if (candidate.endsWith('.ts') || candidate.endsWith('.tsx')) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return this.moduleFor(candidate)
      }
    }
    return null
  }

  /** Finds the declaration a module exports under `name`, following re-exports. */
  private findExport(module: ModuleInfo, name: string, seen: Set<string>): { node: ts.Node; module: ModuleInfo } | null {
    if (seen.has(module.file)) return null
    seen.add(module.file)

    for (const stmt of module.sourceFile.statements) {
      const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) || [] : []
      const isExported = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      const isDefault = modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)

      if (isExported && (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt))) {
        if ((name === 'default' && isDefault) || stmt.name?.text === name) return { node: stmt, module }
      }
      if (isExported && ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name) return { node: decl, module }
        }
      }
      if (ts.isExportAssignment(stmt) && name === 'default') {
        const expr = stmt.expression
        if (ts.isIdentifier(expr)) {
          const local = module.declarations.get(expr.text)
          if (local) return { node: local, module }
        }
        return { node: expr, module }
      }
      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
        const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (el.name.text !== name) continue
            const original = (el.propertyName ?? el.name).text
            if (spec) {
              const target = spec.startsWith('.') ? this.resolveModule(module.file, spec) : null
              return target ? this.findExport(target, original, seen) : null
            }
            const local = module.declarations.get(original)
            if (local) return { node: local, module }
          }
        } else if (!stmt.exportClause && spec && spec.startsWith('.')) {
          const target = this.resolveModule(module.file, spec)
          const hit = target ? this.findExport(target, name, seen) : null
          if (hit) return hit
        }
      }
    }

    return null
  }
}

/** Strips `as`, `satisfies`, `!` and parentheses, so `'fs' as any` reads as the literal `'fs'`. */
function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node
  while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)
    || ts.isParenthesizedExpression(current) || ts.isTypeAssertionExpression(current)) {
    current = current.expression
  }
  return current
}

/** True when the identifier is the name being declared, not a reference to something else. */
function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent
  if (!parent) return false
  if ((ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isVariableDeclaration(parent)
    || ts.isParameter(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
    || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)
    || ts.isPropertyAssignment(parent) || ts.isBindingElement(parent)) && (parent as any).name === node) return true
  // `obj.name`: the member name is not a free identifier
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
  return false
}

/**
 * Finds cycles in the helper graph, e.g. a helper that uses another helper
 * which uses the first one back. Dynamic lookups are ignored.
 * Each cycle is listed once, as the ids in order with the first id repeated at the end.
 *
 * @param helpers - introspection entries with their `uses` lists
 */
export function findDependencyCycles(helpers: Array<{ id: string; uses?: HelperDependency[] }>): string[][] {
  const graph = new Map(helpers.map((h) => [h.id, (h.uses || []).filter((d) => !d.dynamic).map((d) => d.id)]))
  const state = new Map<string, 'active' | 'done'>()
  const stack: string[] = []
  const cycles: string[][] = []
  const seen = new Set<string>()

  const visit = (id: string) => {
    state.set(id, 'active')
    stack.push(id)
    for (const next of graph.get(id) || []) {
      if (state.get(next) === 'active') {
        const cycle = stack.slice(stack.indexOf(next))
        const key = [...cycle].sort().join(',')
        if (!seen.has(key)) {
          seen.add(key)
          cycles.push([...cycle, next])
        }
      } else if (!state.has(next)) {
        visit(next)
      }
    }
    stack.pop()
    state.set(id, 'done')
  }

  for (const id of [...graph.keys()].sort()) if (!state.has(id)) visit(id)
  return cycles
}
