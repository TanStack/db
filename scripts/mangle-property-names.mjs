import ts from 'typescript'

// A variable binding cannot collide with an object property. Keep all static
// property spellings, including quoted/computed keys and destructuring keys.
// Unknown dynamic keys remain subject to the mangler's public/serialized-shape
// exclusions; neither this inventory nor a list of local variables proves them.
export function propertyNames(source) {
  const names = new Set()
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && /^[A-Za-z_$][\w$]*$/.test(node.text))
      names.add(node.text)
    if (ts.isIdentifier(node)) {
      const parent = node.parent
      if (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isNamedDeclaration(parent) &&
          parent.name === node &&
          (ts.isPropertySignature(parent) ||
            ts.isMethodSignature(parent) ||
            ts.isPropertyDeclaration(parent) ||
            ts.isMethodDeclaration(parent) ||
            ts.isPropertyAssignment(parent) ||
            ts.isEnumMember(parent) ||
            ts.isShorthandPropertyAssignment(parent) ||
            ts.isGetAccessorDeclaration(parent) ||
            ts.isSetAccessorDeclaration(parent) ||
            (ts.isParameter(parent) &&
              ts.isParameterPropertyDeclaration(parent, parent.parent)))) ||
        (ts.isBindingElement(parent) &&
          ts.isObjectBindingPattern(parent.parent) &&
          !parent.dotDotDotToken &&
          (parent.propertyName ?? parent.name) === node)
      )
        names.add(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}
