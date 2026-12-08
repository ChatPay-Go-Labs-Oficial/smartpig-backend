import { ApiProperty } from '@nestjs/swagger';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { RAMP_PROVIDERS } from '../ramp-capabilities.service';
import { RAMP_COUNTRIES } from '../ramp-rails';

/** Valor em unidades inteiras da moeda, com até duas casas: "200", "200.50". */
const AMOUNT_REGEX = /^\d{1,9}(\.\d{1,2})?$/;
const AMOUNT_MESSAGE = 'Use um valor como 200 ou 200.50.';

/**
 * O app atual manda `userId` em toda requisição; o backend só o compara com o
 * dono do login. Fica aceito aqui para o mesmo cliente servir às duas rotas.
 */
class OwnedRequestDto {
  @ApiProperty({
    required: false,
    description: 'Comparado com o dono do login',
  })
  @IsOptional()
  @IsString()
  userId?: string;
}

export class DepositQuoteDto extends OwnedRequestDto {
  @ApiProperty({
    enum: RAMP_COUNTRIES,
    example: 'MX',
    description: 'País do cadastro que faz a operação (um cadastro por país).',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsIn(RAMP_COUNTRIES)
  country: string;

  @ApiProperty({
    required: false,
    example: '200.00',
    description:
      'Quanto a pessoa paga, na moeda do país do cadastro. Informe este ou amountUsd.',
  })
  @IsOptional()
  @Matches(AMOUNT_REGEX, { message: AMOUNT_MESSAGE })
  amount?: string;

  @ApiProperty({
    required: false,
    example: '10.00',
    description: 'Quanto a pessoa quer receber, em dólar, já sem as taxas.',
  })
  @IsOptional()
  @Matches(AMOUNT_REGEX, { message: AMOUNT_MESSAGE })
  amountUsd?: string;

  @ApiProperty({ required: false, enum: RAMP_PROVIDERS })
  @IsOptional()
  @IsIn(RAMP_PROVIDERS)
  provider?: (typeof RAMP_PROVIDERS)[number];

  @ApiProperty({
    required: false,
    example: '+573001234567',
    description: 'Colômbia (PSE): telefone de quem paga.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  payerPhone?: string;

  @ApiProperty({
    required: false,
    example: '1007',
    description: 'Colômbia (PSE): banco de quem paga.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  payerBankCode?: string;
}

export class WithdrawalQuoteDto extends OwnedRequestDto {
  @ApiProperty({
    enum: RAMP_COUNTRIES,
    example: 'MX',
    description: 'País do cadastro que faz a operação (um cadastro por país).',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsIn(RAMP_COUNTRIES)
  country: string;

  @ApiProperty({
    example: '10.00',
    description: 'Quanto sai da carteira, em dólar.',
  })
  @Matches(AMOUNT_REGEX, { message: AMOUNT_MESSAGE })
  amountUsd: string;

  @ApiProperty({
    required: false,
    description: 'Conta do cadastro que recebe. Sem ela, vale a mais recente.',
  })
  @IsOptional()
  @IsString()
  bankAccountId?: string;

  @ApiProperty({ required: false, enum: RAMP_PROVIDERS })
  @IsOptional()
  @IsIn(RAMP_PROVIDERS)
  provider?: (typeof RAMP_PROVIDERS)[number];
}

export class CreateRampOrderDto extends OwnedRequestDto {
  @ApiProperty({ description: 'Id da cotação que a pessoa confirmou' })
  @IsString()
  @IsNotEmpty()
  quoteId: string;
}

export class WithdrawalSignatureDto extends OwnedRequestDto {
  @ApiProperty({ description: 'A autorização do saque, assinada no aparelho' })
  @IsString()
  @IsNotEmpty()
  signedXdr: string;
}

export class OwnedBodyDto extends OwnedRequestDto {}
