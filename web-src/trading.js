// Source for web/vendor/trading.js (bundled with esbuild; see web-src/README.md).
// Thin wrapper around the exchange signing library. It exposes only what the
// site needs: enabling a trading key, placing and cancelling orders, and
// setting leverage. It never has access to funds withdrawal.
import { ExchangeClient, HttpTransport } from '@nktkas/hyperliquid';
import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils';
import { createWalletClient, custom } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { arbitrum } from 'viem/chains';

const transport = new HttpTransport();
const agent = (privateKey) => new ExchangeClient({ transport, wallet: privateKeyToAccount(privateKey) });

window.LVTrade = {
  // A trading key lives only in this browser. It can place and cancel orders
  // for the account that approves it, and cannot withdraw or transfer funds.
  newAgent() {
    const privateKey = generatePrivateKey();
    return { privateKey, address: privateKeyToAccount(privateKey).address };
  },
  agentAddress: (privateKey) => privateKeyToAccount(privateKey).address,
  // One wallet signature from the account owner authorises the trading key.
  approveAgent(provider, userAddress, agentAddress) {
    const wallet = createWalletClient({ account: userAddress, chain: arbitrum, transport: custom(provider) });
    return new ExchangeClient({ transport, wallet }).approveAgent({ agentAddress, agentName: 'LEVERINK' });
  },
  // Withdrawals are signed by the account owner's wallet, never by the trading
  // key, and always go back to the owner's own address.
  withdraw(provider, userAddress, amount) {
    const wallet = createWalletClient({ account: userAddress, chain: arbitrum, transport: custom(provider) });
    return new ExchangeClient({ transport, wallet }).withdraw3({ destination: userAddress, amount });
  },
  // Withdraws USDC from the trading (perps) balance to the user's own address
  // on another network through Circle's CCTP. `domain` is the CCTP domain of
  // the destination (21 = Ink), not an EVM chain id. Empty `data` asks the
  // bridge to deliver the funds automatically. Signed by the user's wallet.
  withdrawToChain(provider, userAddress, amount, domain) {
    const wallet = createWalletClient({ account: userAddress, chain: arbitrum, transport: custom(provider) });
    return new ExchangeClient({ transport, wallet }).sendToEvmWithData({
      token: 'USDC', amount, sourceDex: '', destinationRecipient: userAddress,
      addressEncoding: 'hex', destinationChainId: domain, gasLimit: 200000, data: '0x',
    });
  },
  // The site's own fee: the account owner approves a maximum rate once, with
  // their own wallet. `maxFeeRate` is a percentage string such as "0.03%".
  approveBuilderFee(provider, userAddress, builder, maxFeeRate) {
    const wallet = createWalletClient({ account: userAddress, chain: arbitrum, transport: custom(provider) });
    return new ExchangeClient({ transport, wallet }).approveBuilderFee({ builder, maxFeeRate });
  },
  order: (privateKey, params) => agent(privateKey).order(params),
  cancel: (privateKey, asset, oid) => agent(privateKey).cancel({ cancels: [{ a: asset, o: oid }] }),
  updateLeverage: (privateKey, asset, leverage) => agent(privateKey).updateLeverage({ asset, isCross: true, leverage }),
  formatPrice,
  formatSize,
};
