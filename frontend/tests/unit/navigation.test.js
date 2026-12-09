import { getNavigationItems, navigationItems } from '@/utils/navigation'
import router from '@/router'

describe('navigationItems', () => {
  it('uses unique route names', () => {
    const routes = navigationItems.map((item) => item.route)
    expect(new Set(routes).size).toBe(routes.length)
  })

  it.each([false, true])('keeps Overview first when mobile is %s', (mobile) => {
    expect(getNavigationItems({ mobile })[0]).toMatchObject({
      label: 'Overview',
      route: 'Overview',
    })
  })

  it('omits desktop-only destinations on mobile', () => {
    const mobileRoutes = getNavigationItems({ mobile: true }).map(
      (item) => item.route,
    )
    expect(mobileRoutes).not.toContain('Dashboard')
    expect(mobileRoutes).not.toContain('Calendar')
    expect(mobileRoutes).toContain('Leads')
  })

  it('redirects old Performance links to Overview with their query', () => {
    const overview = router.getRoutes().find((r) => r.name === 'Overview')
    expect(overview.path).toBe('/overview')
    const old = router.getRoutes().find((r) => r.name === 'Performance')
    expect(old.path).toBe('/performance')
    expect(
      old.redirect({ query: { tab: 'costs', period: 'quarter' } }),
    ).toEqual({ name: 'Overview', query: { tab: 'costs', period: 'quarter' } })
  })
})
