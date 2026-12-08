import { Module } from '@nestjs/common';
import { EtherfuseApiService } from './etherfuse-api.service';

/** Cliente da API nova da Etherfuse (peça 1d), separado do protótipo. */
@Module({
  providers: [EtherfuseApiService],
  exports: [EtherfuseApiService],
})
export class EtherfuseApiModule {}
