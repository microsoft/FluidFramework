## TestClass

Test class

<h3 id="testclass-signature">Signature</h3>

```typescript
export declare class TestClass<TTypeParameterA, TTypeParameterB> extends TestAbstractClass
```

**Extends**: [TestAbstractClass](docs/test-suite-a/testabstractclass-class)

#### Type Parameters

| Parameter | Description |
| - | - |
| TTypeParameterA | A type parameter |
| TTypeParameterB | Another type parameter |

<h3 id="testclass-remarks">Remarks</h3>

Here are some remarks about the class

### Constructors

| Constructor | Description |
| - | - |
| [(constructor)(privateProperty, protectedProperty, testClassProperty, testClassEventProperty)](docs/test-suite-a/testclass-_constructor_-constructor) | Test class constructor |

### Static Properties

| Property | Type | Description |
| - | - | - |
| [testClassStaticProperty](docs/test-suite-a/testclass-testclassstaticproperty-property) | (foo: number) => string | Test static class property |

### Static Methods

| Method | Inherited From | Return Type | Description |
| - | - | - | - |
| [getDefaultLabel()](docs/test-suite-a/testabstractclass-getdefaultlabel-method) | [TestAbstractClass](docs/test-suite-a/testabstractclass-class) | string | Returns the default label for this class. |
| [testClassStaticMethod(foo)](docs/test-suite-a/testclass-testclassstaticmethod-method) | | string | Test class static method |

### Events

| Property | Modifiers | Type | Description |
| - | - | - | - |
| [testClassEventProperty](docs/test-suite-a/testclass-testclasseventproperty-property) | `readonly` | () => void | Test class event property |

### Properties

| Property | Inherited From | Modifiers | Type | Description |
| - | - | - | - | - |
| [abstractPropertyGetter](docs/test-suite-a/testclass-abstractpropertygetter-property) | | `readonly` | [TestMappedType](docs/test-suite-a/testmappedtype-typealias) | <p>A test abstract getter property.</p><p>@escapedTag</p> |
| [protectedProperty](docs/test-suite-a/testabstractclass-protectedproperty-property) | [TestAbstractClass](docs/test-suite-a/testabstractclass-class) | `protected`, `readonly` | [TestEnum](docs/test-suite-a/testenum-enum) | A test protected property. |
| [testClassGetterProperty](docs/test-suite-a/testclass-testclassgetterproperty-property) | | `virtual` | number | Test class property with both a getter and a setter. |
| [testClassProperty](docs/test-suite-a/testclass-testclassproperty-property) | | `readonly` | TTypeParameterB | Test class property |

### Methods

| Method | Inherited From | Modifiers | Return Type | Description |
| - | - | - | - | - |
| [publicAbstractMethod()](docs/test-suite-a/testclass-publicabstractmethod-method) | | | void | A test public abstract method. |
| [sealedMethod()](docs/test-suite-a/testabstractclass-sealedmethod-method) | [TestAbstractClass](docs/test-suite-a/testabstractclass-class) | `protected`, `sealed` | string | A test `@sealed` method. |
| [testClassMethod(input)](docs/test-suite-a/testclass-testclassmethod-method) | | `sealed` | TTypeParameterA | Test class method |
| [virtualMethod()](docs/test-suite-a/testclass-virtualmethod-method) | | | number | Overrides [virtualMethod()](docs/test-suite-a/testabstractclass-virtualmethod-method). |

<h3 id="testclass-see-also">See Also</h3>

[TestAbstractClass](docs/test-suite-a/testabstractclass-class)
