export function accountService(ctx) {
  const options = (site) => ({ headless: true, userDataDir: 'shared/' + site })
  return {
    bilibili: () => ctx.bilibili || ctx.get?.('bilibili'),
    status: (site) => ({ site, state: 'public', busy: false, pending: null, retryAt: 0 }),
    async openLogin(site) {
      const browser = await ctx.puppeteer.launch(options(site))
      await browser.close()
    },
    async withPage(site, read) {
      const browser = await ctx.puppeteer.launch(options(site))
      try {
        return await read(await browser.newPage())
      } finally {
        await browser.close()
      }
    },
  }
}
