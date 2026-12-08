import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { RampAvailability } from '@prisma/client';

/** Ajuste de uma rota de rampa pelo admin. Campo ausente fica como está. */
export class UpdateRampRouteConfigDto {
  @ApiProperty({
    description:
      'ENABLED libera para todos; DISABLED, para ninguém; RESTRICTED, só para as contas de allowedUserIds.',
    enum: RampAvailability,
    required: false,
  })
  @IsOptional()
  @IsEnum(RampAvailability)
  availability?: RampAvailability;

  @ApiProperty({
    description:
      'Contas (users.id) liberadas quando a rota está RESTRICTED. Substitui a lista inteira.',
    type: [String],
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  allowedUserIds?: string[];

  @ApiProperty({
    description: 'Valor mínimo por operação, em dólar.',
    example: 10,
    required: false,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  minUsd?: number;

  @ApiProperty({
    description: 'Valor máximo por operação, em dólar.',
    example: 10000,
    required: false,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  maxUsd?: number;

  @ApiProperty({
    description:
      'Prazo típico até o dinheiro chegar, em minutos. null apaga (não informado).',
    example: 30,
    required: false,
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(43_200)
  estimatedArrivalMinutes?: number | null;
}
