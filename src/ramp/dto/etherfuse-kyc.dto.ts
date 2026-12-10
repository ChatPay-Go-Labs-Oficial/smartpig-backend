import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  ValidateNested,
} from 'class-validator';

const HTTPS = { protocols: ['https'], require_protocol: true };

export const ADDRESS_PROOF_TYPES = [
  'UTILITY_BILL',
  'BANK_STATEMENT',
  'TAX_BILL',
  'EMPLOYMENT_CERTIFICATE',
  'PROPERTY_DEED',
  'INVOICE',
] as const;

export const ID_DOCUMENT_TYPES = ['ID_CARD', 'PASSPORT', 'DRIVERS'] as const;

export class EtherfuseAddressProofDto {
  @ApiProperty({
    description: 'Endereço devolvido por POST /ramp/upload.',
  })
  @IsUrl(HTTPS)
  @MaxLength(2048)
  url: string;

  @ApiProperty({ enum: ADDRESS_PROOF_TYPES, example: 'UTILITY_BILL' })
  @IsIn(ADDRESS_PROOF_TYPES)
  type: (typeof ADDRESS_PROOF_TYPES)[number];
}

export class EtherfuseDocumentDto {
  @ApiProperty({ enum: ID_DOCUMENT_TYPES, example: 'ID_CARD' })
  @IsIn(ID_DOCUMENT_TYPES)
  type: (typeof ID_DOCUMENT_TYPES)[number];

  @ApiProperty({ description: 'Endereço devolvido por POST /ramp/upload.' })
  @IsUrl(HTTPS)
  @MaxLength(2048)
  frontUrl: string;

  @ApiProperty({
    required: false,
    description: 'Verso, menos no passaporte.',
  })
  @IsOptional()
  @IsUrl(HTTPS)
  @MaxLength(2048)
  backUrl?: string;
}

/**
 * Cadastro da Etherfuse no México. No primeiro envio, RFC,
 * profissão e comprovante; no reenvio, só o que a Etherfuse pediu para
 * corrigir (inclusive um documento novo). Os arquivos sobem antes por
 * POST /ramp/upload, como no resto do cadastro.
 */
export class EtherfuseKycSubmitDto {
  @ApiProperty({
    required: false,
    description: 'Comparado com o dono do login',
  })
  @IsOptional()
  @IsString()
  userId?: string;

  @ApiProperty({
    required: false,
    example: 'Ana',
    description:
      'Nome corrigido, só no reenvio e junto com `lastName`. Vale só para este cadastro.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  firstName?: string;

  @ApiProperty({
    required: false,
    example: 'López González',
    description: 'Os dois sobrenomes, juntos, como no CURP.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  lastName?: string;

  @ApiProperty({
    required: false,
    example: 'HEGL900101AB6',
    description: 'RFC.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  taxId?: string;

  @ApiProperty({
    required: false,
    description: 'Código da lista GET /ramp/etherfuse/occupations.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  occupationCode?: string;

  @ApiProperty({ required: false, type: EtherfuseAddressProofDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EtherfuseAddressProofDto)
  addressProof?: EtherfuseAddressProofDto;

  @ApiProperty({ required: false, type: EtherfuseDocumentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EtherfuseDocumentDto)
  document?: EtherfuseDocumentDto;
}
