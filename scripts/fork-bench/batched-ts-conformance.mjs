import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

const conformanceRequire = createRequire(path.join(REPO_ROOT, 'packages/react-conformance/package.json'));
const ts = conformanceRequire('typescript');
const { withCompilerOptions } = conformanceRequire('react-docgen-typescript');

const CALLBACK_REGEX = /^on(?!Render[A-Z])[A-Z]/;

// --- Exact port of packages/react-conformance/src/utils/getCallbackArguments.ts & validateCallbackArguments.ts ---

function identifierToString(node) {
  if (typeof node.escapedText !== 'string') {
    throw new Error('An identifier is not a string');
  }
  return node.escapedText;
}

function keywordNodeToPrimitive(node) {
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return 'boolean';
  if (node.kind === ts.SyntaxKind.NumberKeyword) return 'number';
  if (node.kind === ts.SyntaxKind.StringKeyword) return 'string';
  if (node.kind === ts.SyntaxKind.UndefinedKeyword) return undefined;
  throw new Error(`Found unexpected ${node.kind} node: "${node.getText()}"`);
}

function literalNodeToPrimitive(node) {
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.StringLiteral) return node.getText();
  throw new Error(`Unexpected literal node kind (${node.kind})`);
}

function parseArgumentName(name) {
  if (!name) {
    throw new Error(`Received ${typeof name} instead of a node from TS AST`);
  }
  if (!ts.isIdentifier(name)) {
    throw new Error('An argument in a callback should be an identifier');
  }
  return identifierToString(name);
}

function isIntrinsicType(type) {
  return Object.prototype.hasOwnProperty.call(type, 'intrinsicName');
}

function typeHasSubtypes(type) {
  return Array.isArray(type.types);
}

function typeToString(typeChecker, type) {
  if (isIntrinsicType(type)) {
    return type.intrinsicName;
  }

  if (type.symbol?.declarations?.length) {
    const firstDeclaration = type.symbol.declarations[0];
    const fileName = firstDeclaration.parent.getSourceFile().fileName;

    if (/\/node_modules\/@types\/react\//.test(fileName)) {
      return 'React.' + type.symbol.escapedName;
    }

    if (/\/node_modules\//.test(fileName)) {
      const escapedName = type.symbol.escapedName;
      if (escapedName === '__type') {
        throw new Error(`Type "${typeChecker.typeToString(type)}" is too complex to resolve`);
      }
      return escapedName;
    }

    return parseArgumentType(typeChecker, firstDeclaration);
  }

  if (typeHasSubtypes(type)) {
    return type.types.map(t => typeToString(typeChecker, t));
  }

  return typeChecker.typeToString(type);
}

function parseArgumentType(typeChecker, typeNode) {
  if (!typeNode) {
    throw new Error(`Received ${typeof typeNode} instead of a node from TS AST`);
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return typeNode.members.reduce((acc, member) => {
      if (!ts.isPropertySignature(member)) {
        throw new Error('Unhandled non-property signature in type literal');
      }
      return {
        ...acc,
        [parseArgumentName(member.name)]: parseArgumentType(typeChecker, member.type),
      };
    }, {});
  }

  if (ts.isTypeReferenceNode(typeNode)) {
    return typeToString(typeChecker, typeChecker.getTypeAtLocation(typeNode));
  }

  if (ts.isArrayTypeNode(typeNode)) {
    return 'Array';
  }

  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.map(t => parseArgumentType(typeChecker, t));
  }

  if (ts.isLiteralTypeNode(typeNode)) {
    return literalNodeToPrimitive(typeNode.literal);
  }

  if (ts.isClassDeclaration(typeNode)) {
    return typeNode.name?.escapedText;
  }

  if (ts.isInterfaceDeclaration(typeNode)) {
    return typeNode.members.reduce((acc, member) => {
      const propertyName = parseArgumentName(member.name);
      return {
        ...acc,
        [propertyName]: parseArgumentType(typeChecker, member.type),
      };
    }, {});
  }

  // eslint-disable-next-line no-bitwise
  if (typeNode.kind & ts.SyntaxKind.IsKeyword) {
    return keywordNodeToPrimitive(typeNode);
  }

  throw new Error(`Failed to parse unknown argument type (${typeNode.kind})`);
}

function parseFunctionArguments(typeChecker, typeNode) {
  if (!ts.isFunctionTypeNode(typeNode)) {
    throw new Error(`Received AST node with wrong kind (${typeNode.kind})`);
  }
  return typeNode.parameters.map(parameter => [
    parseArgumentName(parameter.name),
    parseArgumentType(typeChecker, parameter.type),
  ]);
}

function findPropertySignature(typeChecker, sourceFile, typeName, propertyName, seen) {
  if (seen.some(x => x.fileName === sourceFile.fileName && x.typeName === typeName)) {
    return undefined;
  }
  seen.push({ typeName, fileName: sourceFile.fileName });

  for (const statement of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name?.escapedText === typeName) {
      return statement.members.find(
        member => ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.escapedText === propertyName,
      );
    }

    if (ts.isClassDeclaration(statement) && statement.name?.escapedText === typeName) {
      return statement.members.find(
        member => ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.escapedText === propertyName,
      );
    }

    if (ts.isTypeAliasDeclaration(statement)) {
      if (statement.name.escapedText === typeName) {
        const statementType = typeChecker.getTypeFromTypeNode(statement.type);
        const property = typeChecker.getPropertyOfType(statementType, propertyName);
        if (property?.valueDeclaration && ts.isPropertySignature(property.valueDeclaration)) {
          return property.valueDeclaration;
        }
      } else {
        const found = findPropertySignature(
          typeChecker,
          statement.type.getSourceFile(),
          statement.name.escapedText,
          propertyName,
          seen,
        );
        if (found) {
          return found;
        }
      }
    }
  }

  return undefined;
}

function getCallbackArguments(program, filename, typeName, propertyName) {
  const typeChecker = program.getTypeChecker();
  const sourceFile = program.getSourceFiles().find(file => file.fileName.includes(filename));

  if (!sourceFile) {
    throw new Error(`File (${filename}) was not found in TS program`);
  }

  const propertySignature = findPropertySignature(typeChecker, sourceFile, typeName, propertyName, []);
  if (!propertySignature) {
    throw new Error(`File (${filename}) does not contain definition for type "${typeName}.${propertyName}"`);
  }
  if (!propertySignature.type) {
    throw new Error(`Definition for "${typeName}.${propertyName}" does not have a type`);
  }

  if (ts.isTypeReferenceNode(propertySignature.type)) {
    const typeAtLocation = typeChecker.getTypeAtLocation(propertySignature.type);
    const typeDeclarations = typeAtLocation.symbol?.declarations;
    if (typeDeclarations?.length !== 1) {
      throw new Error(`Definition for "${typeName}.${propertyName}" has multiple declarations`);
    }
    return parseFunctionArguments(typeChecker, typeDeclarations[0]);
  }

  return parseFunctionArguments(typeChecker, propertySignature.type);
}

function validateEventArgument(value) {
  const normalizedValue = Array.isArray(value) ? value : [value];
  for (const valueInUnion of normalizedValue) {
    if (typeof valueInUnion === 'undefined') {
      continue;
    }
    if (typeof valueInUnion === 'string') {
      if (valueInUnion === 'Event' || valueInUnion === 'React.SyntheticEvent') {
        throw new Error('First (event) argument cannot use generic React.SyntheticEvent or Event types');
      }
      if (valueInUnion.endsWith('Event')) {
        continue;
      }
    }
    throw new Error('First (event) argument may only have type "undefined", React.*Event or *Event');
  }
}

function validateDataArgument(value) {
  if (Array.isArray(value)) {
    throw new Error('Second (data) argument cannot be a union');
  }
  if (value === null || typeof value !== 'object') {
    throw new Error('Second (data) argument should be represented by a type declaration or interface');
  }
}

function validateCallbackArguments(callbackArguments) {
  const argumentNames = Object.keys(callbackArguments);
  if (argumentNames.length !== 2) {
    throw new Error(`A callback should have two arguments, it has ${argumentNames.length}`);
  }
  validateEventArgument(callbackArguments[0][1]);
  validateDataArgument(callbackArguments[1][1]);
}

// --- Static AST discovery of isConformant calls in package test files ---

function walkTestFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__snapshots__' || entry.name === 'node_modules') {
        continue;
      }
      walkTestFiles(full, out);
    } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur)))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getPropNameText(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function extractStringArray(expr) {
  const unwrapped = unwrapExpr(expr);
  if (!unwrapped || !ts.isArrayLiteralExpression(unwrapped)) {
    return [];
  }
  const values = [];
  for (const el of unwrapped.elements) {
    const u = unwrapExpr(el);
    if (u && (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u))) {
      values.push(u.text);
    }
  }
  return values;
}

function findObjectProp(objLiteral, targetKey) {
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropNameText(prop.name) === targetKey) {
      return unwrapExpr(prop.initializer);
    }
  }
  return null;
}

function discoverConformanceTargets(pkgDir) {
  const componentsDir = path.join(pkgDir, 'src', 'components');
  const testFiles = walkTestFiles(componentsDir).sort();
  const targets = [];

  for (const testFile of testFiles) {
    const sourceText = fs.readFileSync(testFile, 'utf8');
    if (!sourceText.includes('isConformant')) {
      continue;
    }

    const sf = ts.createSourceFile(testFile, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'isConformant') {
        const arg0 = unwrapExpr(node.arguments[0]);
        if (arg0 && ts.isObjectLiteralExpression(arg0)) {
          const displayNameNode = findObjectProp(arg0, 'displayName');
          const displayName =
            displayNameNode &&
            (ts.isStringLiteral(displayNameNode) || ts.isNoSubstitutionTemplateLiteral(displayNameNode))
              ? displayNameNode.text
              : null;

          const componentPathNode = findObjectProp(arg0, 'componentPath');
          const componentPath =
            componentPathNode &&
            (ts.isStringLiteral(componentPathNode) || ts.isNoSubstitutionTemplateLiteral(componentPathNode))
              ? path.resolve(path.dirname(testFile), componentPathNode.text)
              : testFile.replace('.test', '');

          const disabledTests = extractStringArray(findObjectProp(arg0, 'disabledTests'));
          const testOptionsNode = findObjectProp(arg0, 'testOptions');

          let ignoreProps = [];
          let legacyCallbacks = [];
          if (testOptionsNode && ts.isObjectLiteralExpression(testOptionsNode)) {
            const ccn = findObjectProp(testOptionsNode, 'consistent-callback-names');
            if (ccn && ts.isObjectLiteralExpression(ccn)) {
              ignoreProps = extractStringArray(findObjectProp(ccn, 'ignoreProps'));
            }
            const cca = findObjectProp(testOptionsNode, 'consistent-callback-args');
            if (cca && ts.isObjectLiteralExpression(cca)) {
              legacyCallbacks = extractStringArray(findObjectProp(cca, 'legacyCallbacks'));
            }
          }

          if (displayName) {
            targets.push({
              displayName,
              testFile,
              componentPath,
              disabledTests,
              ignoreProps,
              legacyCallbacks,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return targets;
}

function getCompilerOptions(tsconfigPath) {
  const basePath = path.dirname(tsconfigPath);
  const { config, error } = ts.readConfigFile(tsconfigPath, filename => fs.readFileSync(filename, 'utf8'));
  if (error !== undefined) {
    throw new Error(`Cannot load tsconfig ${tsconfigPath}: ${error.messageText}`);
  }
  const { options, errors } = ts.parseJsonConfigFileContent(config, ts.sys, basePath, {}, tsconfigPath);
  if (errors && errors.length) {
    throw new Error(`Failed to parse tsconfig ${tsconfigPath}: ${errors[0].messageText}`);
  }
  return options;
}

// --- Main execution ---

function parseArgs(argv) {
  const opts = {
    pkgDir: path.join(REPO_ROOT, 'packages/react-components/react-table/library'),
    tsconfigName: 'tsconfig.spec.json',
    jsonOut: null,
  };
  for (const arg of argv) {
    if (arg.startsWith('--pkg-dir=')) {
      opts.pkgDir = path.resolve(REPO_ROOT, arg.slice('--pkg-dir='.length));
    } else if (arg.startsWith('--tsconfig=')) {
      opts.tsconfigName = arg.slice('--tsconfig='.length);
    } else if (arg.startsWith('--json-out=')) {
      opts.jsonOut = path.resolve(arg.slice('--json-out='.length));
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const totalStart = performance.now();

const tDiscover0 = performance.now();
const targets = discoverConformanceTargets(opts.pkgDir);
const discoverMs = performance.now() - tDiscover0;

if (targets.length === 0) {
  console.error(`No isConformant targets discovered under ${opts.pkgDir}`);
  process.exit(1);
}

const tsconfigPath = path.join(opts.pkgDir, opts.tsconfigName);
const rootIndexPath = path.join(opts.pkgDir, 'src', 'index.ts');

const tProg0 = performance.now();
const compilerOptions = getCompilerOptions(tsconfigPath);
const program = ts.createProgram([rootIndexPath], compilerOptions);
const parser = withCompilerOptions(program.getCompilerOptions(), {
  propFilter: prop => !/@types[\\/]react[\\/]|\breact[\\/]index\.d\.ts$/.test(prop.parent?.fileName || ''),
});
const createProgramMs = performance.now() - tProg0;

let docgenParseMs = 0;
let checksMs = 0;

const summary = {
  pkgDir: path.relative(REPO_ROOT, opts.pkgDir),
  tsconfig: opts.tsconfigName,
  componentsDiscovered: targets.length,
  componentsChecked: 0,
  // Active Jest-equivalent checks (each registered `it()` in defaultTests.tsx):
  activeChecksPassed: 0,
  activeChecksFailed: 0,
  // Total 4-rule evaluations across all components (4 * N minus disabled):
  ruleEvaluations: 0,
  omitsSizePropNeedsRender: 0,
  legacyCallbacksValidated: 0,
  failures: [],
  perComponent: [],
  timingsMs: {
    discoverMs: 0,
    createProgramMs: 0,
    docgenParseMs: 0,
    checksMs: 0,
    totalMs: 0,
  },
};

for (const target of targets) {
  const { displayName, componentPath, disabledTests, ignoreProps, legacyCallbacks } = target;
  const compResult = {
    displayName,
    componentPath: path.relative(REPO_ROOT, componentPath),
    propCount: 0,
    checks: {},
  };

  if (!program.getSourceFile(componentPath)) {
    const msg = `Component file "${componentPath}" is not referenced from ${rootIndexPath}`;
    summary.failures.push({ component: displayName, check: 'source-file', message: msg });
    summary.activeChecksFailed++;
    continue;
  }

  const tDoc0 = performance.now();
  const docs = parser.parseWithProgramProvider(componentPath, () => program);
  docgenParseMs += performance.now() - tDoc0;

  const mainComponents = docs.filter(doc => doc.displayName === displayName);
  if (mainComponents.length !== 1) {
    const msg = `Expected 1 ComponentDoc for "${displayName}" at "${componentPath}", found ${mainComponents.length} (${docs.map(d => d.displayName).join(', ')})`;
    summary.failures.push({ component: displayName, check: 'docgen', message: msg });
    summary.activeChecksFailed++;
    continue;
  }

  const componentInfo = mainComponents[0];
  const propNames = Object.keys(componentInfo.props);
  compResult.propCount = propNames.length;
  summary.componentsChecked++;

  const tCheck0 = performance.now();

  // 1. omits-size-prop (mirrors defaultTests.tsx lines 147-177)
  if (!disabledTests.includes('omits-size-prop')) {
    summary.ruleEvaluations++;
    const sizeType = componentInfo.props.size?.type?.name;
    const hasHtmlSize = Boolean(componentInfo.props.htmlSize);
    if (!sizeType || hasHtmlSize) {
      compResult.checks['omits-size-prop'] = 'not-applicable (no custom size prop)';
    } else {
      const sizeIsString = /\bstring\b/.test(sizeType);
      const sizeLiteralMatch = sizeType.match(/"(.*?)"/);
      if (!sizeIsString || sizeLiteralMatch) {
        compResult.checks['omits-size-prop'] = `not-applicable (size type: ${sizeType})`;
      } else {
        // Matches defaultTests.tsx condition that would register a runtime render test
        summary.omitsSizePropNeedsRender++;
        compResult.checks['omits-size-prop'] = `requires-dom-render (size type: ${sizeType})`;
      }
    }
  }

  // 2. kebab-aria-attributes
  if (!disabledTests.includes('kebab-aria-attributes')) {
    summary.ruleEvaluations++;
    const invalidAriaProps = propNames.filter(prop => prop.startsWith('aria') && !/^aria-[a-z]+$/.test(prop));
    if (invalidAriaProps.length === 0) {
      summary.activeChecksPassed++;
      compResult.checks['kebab-aria-attributes'] = 'pass';
    } else {
      summary.activeChecksFailed++;
      const msg = `Non-kebab aria props: ${invalidAriaProps.join(', ')}`;
      compResult.checks['kebab-aria-attributes'] = `fail: ${msg}`;
      summary.failures.push({ component: displayName, check: 'kebab-aria-attributes', message: msg });
    }
  }

  // 3. consistent-callback-names
  if (!disabledTests.includes('consistent-callback-names')) {
    summary.ruleEvaluations++;
    const invalidCallbackNames = propNames.filter(propName => {
      if (!ignoreProps.includes(propName) && CALLBACK_REGEX.test(propName)) {
        const words = propName.slice(2).match(/[A-Z][a-z]+/g);
        if (words) {
          const lastWord = words[words.length - 1];
          return lastWord.endsWith('ed');
        }
      }
      return false;
    });
    if (invalidCallbackNames.length === 0) {
      summary.activeChecksPassed++;
      compResult.checks['consistent-callback-names'] = 'pass';
    } else {
      summary.activeChecksFailed++;
      const msg = `Callback names ending in "ed": ${invalidCallbackNames.join(', ')}`;
      compResult.checks['consistent-callback-names'] = `fail: ${msg}`;
      summary.failures.push({ component: displayName, check: 'consistent-callback-names', message: msg });
    }
  }

  // 4. consistent-callback-args
  if (!disabledTests.includes('consistent-callback-args')) {
    summary.ruleEvaluations++;
    const legacyNotInProps = legacyCallbacks.filter(cb => !propNames.includes(cb));
    if (legacyNotInProps.length > 0) {
      summary.activeChecksFailed++;
      const msg = `legacyCallbacks not present in props: ${legacyNotInProps.join(', ')}`;
      compResult.checks['consistent-callback-args'] = `fail: ${msg}`;
      summary.failures.push({ component: displayName, check: 'consistent-callback-args', message: msg });
    } else {
      const callbackErrors = {};
      for (const propName of propNames) {
        if (!legacyCallbacks.includes(propName)) {
          continue;
        }
        const propInfo = componentInfo.props[propName];
        if (!propInfo.declarations || propInfo.declarations.length !== 1) {
          callbackErrors[propName] = `Unexpected declarations length (${propInfo.declarations?.length ?? 0})`;
          continue;
        }
        const rootFileName = propInfo.declarations[0].fileName;
        const propsTypeName = propInfo.declarations[0].name;
        try {
          const args = getCallbackArguments(program, rootFileName, propsTypeName, propName);
          validateCallbackArguments(args);
          summary.legacyCallbacksValidated++;
        } catch (err) {
          callbackErrors[propName] = err instanceof Error ? err.message : String(err);
        }
      }
      const errKeys = Object.keys(callbackErrors);
      if (errKeys.length === 0) {
        summary.activeChecksPassed++;
        compResult.checks['consistent-callback-args'] =
          legacyCallbacks.length > 0 ? `pass (${legacyCallbacks.length} legacyCallbacks validated)` : 'pass';
      } else {
        summary.activeChecksFailed++;
        const msg = errKeys.map(k => `${k}: ${callbackErrors[k]}`).join('; ');
        compResult.checks['consistent-callback-args'] = `fail: ${msg}`;
        summary.failures.push({ component: displayName, check: 'consistent-callback-args', message: msg });
      }
    }
  }

  checksMs += performance.now() - tCheck0;
  summary.perComponent.push(compResult);
}

const totalMs = performance.now() - totalStart;
summary.timingsMs = {
  discoverMs: Number(discoverMs.toFixed(1)),
  createProgramMs: Number(createProgramMs.toFixed(1)),
  docgenParseMs: Number(docgenParseMs.toFixed(1)),
  checksMs: Number(checksMs.toFixed(1)),
  totalMs: Number(totalMs.toFixed(1)),
};

if (opts.jsonOut) {
  fs.mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
  fs.writeFileSync(opts.jsonOut, JSON.stringify(summary, null, 2), 'utf8');
}

console.log(
  `[batched-ts-conformance] package=${summary.pkgDir} components=${summary.componentsChecked}/${summary.componentsDiscovered} ` +
    `activeChecks=${summary.activeChecksPassed} pass / ${summary.activeChecksFailed} fail ` +
    `ruleEvaluations=${summary.ruleEvaluations} legacyCallbacksValidated=${summary.legacyCallbacksValidated} ` +
    `omitsSizePropNeedsRender=${summary.omitsSizePropNeedsRender}`,
);
console.log(
  `[batched-ts-conformance] timings: total=${(totalMs / 1000).toFixed(2)}s ` +
    `(discover=${summary.timingsMs.discoverMs}ms, createProgram=${summary.timingsMs.createProgramMs}ms, ` +
    `docgenParse=${summary.timingsMs.docgenParseMs}ms, checks=${summary.timingsMs.checksMs}ms)`,
);

if (summary.failures.length > 0) {
  for (const f of summary.failures) {
    console.error(`FAIL [${f.component}] (${f.check}): ${f.message}`);
  }
  process.exit(1);
}
