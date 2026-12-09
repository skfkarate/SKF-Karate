import { describe, expect, it } from 'vitest'
import { addItemToCart, removeItemFromCart, setItemQuantity } from '@/lib/shop/cartState'

const a = { productId: 'p1', variantId: 'v1', quantity: 1, price: 100, name: 'A', size: 'M', image: 'x' }
const b = { productId: 'p2', variantId: 'v1', quantity: 1, price: 200, name: 'B', size: 'M', image: 'y' }

describe('cart identity uses productId + variantId', () => {
  it('adds two products sharing a variant id as separate lines', () => {
    let cart = addItemToCart([], a)
    cart = addItemToCart(cart, b)
    expect(cart).toHaveLength(2)
    expect(cart.find(c => c.productId === 'p1')?.quantity).toBe(1)
    expect(cart.find(c => c.productId === 'p2')?.quantity).toBe(1)
  })

  it('aggregates only the same product+variant line', () => {
    let cart = addItemToCart([], a)
    cart = addItemToCart(cart, b)
    cart = addItemToCart(cart, { ...a, quantity: 2 })
    expect(cart).toHaveLength(2)
    expect(cart.find(c => c.productId === 'p1')?.quantity).toBe(3)
    expect(cart.find(c => c.productId === 'p2')?.quantity).toBe(1)
  })

  it('updates and removes only the targeted product when variant ids collide', () => {
    let cart = addItemToCart(addItemToCart([], a), b)
    cart = setItemQuantity(cart, 'p1', 'v1', 3)
    expect(cart.find(c => c.productId === 'p1')?.quantity).toBe(3)
    expect(cart.find(c => c.productId === 'p2')?.quantity).toBe(1)
    cart = removeItemFromCart(cart, 'p2', 'v1')
    expect(cart).toHaveLength(1)
    expect(cart[0].productId).toBe('p1')
  })

  it('removes the line when quantity drops to zero', () => {
    const cart = setItemQuantity([a, b], 'p1', 'v1', 0)
    expect(cart).toHaveLength(1)
    expect(cart[0].productId).toBe('p2')
  })
})